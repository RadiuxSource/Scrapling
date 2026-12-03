import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import dotenv from 'dotenv';
import { initializeOwnerMonitoring, touchWorkspace, recordOperationalEvent, ensureWorkspaceTelegramInvite, appendOperationalDetail } from './owner-monitoring.js';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 3000);
const ROOT_DIR = process.cwd();
const DOWNLOADS_DIR = path.join(ROOT_DIR, 'downloads');
const REPORTS_DIR = path.join(ROOT_DIR, 'reports');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');

// Ensure directories exist
[DOWNLOADS_DIR, REPORTS_DIR, LOGS_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

app.use(express.json({ limit: '10mb' }));

let isShuttingDown = false;
let httpServer: ReturnType<typeof app.listen> | null = null;
const SHUTDOWN_GRACE_MS = 24_000;

app.use((req, res, next) => {
  if (isShuttingDown) {
    return res.status(503).json({ success: false, error: 'Server is restarting; please retry shortly.' });
  }
  next();
});

// In-memory active download jobs tracker
interface JobStatus {
  job_id: string;
  title: string;
  media_url: string;
  format_id?: string;
  status: 'queued' | 'starting' | 'downloading' | 'processing_ffmpeg' | 'uploading_telegram' | 'completed' | 'failed';
  progress_percent: number;
  speed_mbps: number;
  eta_seconds: number;
  total_bytes: number;
  output_filename?: string;
  output_path?: string;
  telegram_uploaded?: boolean;
  telegram_error?: string;
  error?: string;
  started_at: number;
  finished_at?: number;
}

const workspaceJobs = new Map<string, Map<string, JobStatus>>();
type NocturnePreparation = {
  id: string; workspaceId: string; sourceUrl: string; title: string;
  status: 'preparing' | 'downloading' | 'ready' | 'failed';
  fileName?: string; durationSeconds?: number; error?: string; createdAt: number;
};
const nocturnePreparations = new Map<string, NocturnePreparation>();
const NOCTURNE_PREPARATIONS_DIR = path.join(ROOT_DIR, 'data', 'nocturne-preparations');
fs.mkdirSync(NOCTURNE_PREPARATIONS_DIR, { recursive: true });
function persistNocturnePreparation(job: NocturnePreparation) {
  const file = path.join(NOCTURNE_PREPARATIONS_DIR, `${job.id}.json`);
  const temporary = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(job));
  fs.renameSync(temporary, file);
}
for (const name of fs.readdirSync(NOCTURNE_PREPARATIONS_DIR).filter((item) => /^nocturne_[0-9a-f-]{36}\.json$/i.test(item))) {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(NOCTURNE_PREPARATIONS_DIR, name), 'utf8')) as NocturnePreparation;
    if (!saved || saved.id !== name.slice(0, -5) || !/^[0-9a-f-]{36}$/i.test(saved.workspaceId)) continue;
    if (saved.status === 'preparing' || saved.status === 'downloading') {
      saved.status = 'failed'; saved.error = 'Scrapling restarted before video preparation finished.';
      persistNocturnePreparation(saved);
    }
    if (saved.status === 'ready' && saved.fileName) {
      const output = path.join(workspaceStoragePaths(saved.workspaceId).downloads, path.basename(saved.fileName));
      if (!fs.existsSync(output)) { saved.status = 'failed'; saved.error = 'Prepared video file is no longer available.'; persistNocturnePreparation(saved); }
    }
    nocturnePreparations.set(saved.id, saved);
  } catch (error: any) { console.warn(`[NOCTURNE Bridge] Could not restore ${name}: ${error.message}`); }
}
const NOCTURNE_BRIDGE_SECRET = process.env.NOCTURNE_SCRAPLING_SECRET || '';
const nocturneStreamSignature = (id: string, expires: number) =>
  createHmac('sha256', WORKSPACE_SECRET).update(`${id}:${expires}`).digest('hex');
function isNocturneBridgeAuthorized(req: express.Request): boolean {
  const supplied = req.get('authorization')?.replace(/^Bearer\s+/i, '') || '';
  if (!NOCTURNE_BRIDGE_SECRET) return false;
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(NOCTURNE_BRIDGE_SECRET);
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}
function getWorkspaceId(): string {
  return workspaceContext.getStore() || 'system';
}
function workspaceStoragePaths(workspaceId = getWorkspaceId()) {
  if (!/^[0-9a-f-]{36}$/i.test(workspaceId)) throw new Error('Invalid browser workspace identifier');
  const root = path.join(ROOT_DIR, 'data', 'workspaces', workspaceId);
  const paths = { root, downloads: path.join(root, 'downloads'), reports: path.join(root, 'reports'), logs: path.join(root, 'logs') };
  [paths.downloads, paths.reports, paths.logs, path.join(paths.logs, 'jobs')].forEach((dir) => fs.mkdirSync(dir, { recursive: true }));
  return paths;
}
function workspaceSettingsFile(workspaceId = getWorkspaceId()) {
  return path.join(workspaceStoragePaths(workspaceId).root, 'settings.json');
}
function getWorkspaceJobs(): Map<string, JobStatus> {
  const workspaceId = getWorkspaceId();
  let jobs = workspaceJobs.get(workspaceId);
  if (!jobs) { jobs = new Map<string, JobStatus>(); workspaceJobs.set(workspaceId, jobs); }
  return jobs;
}

const VALID_JOB_STATUSES = new Set<JobStatus['status']>([
  'queued', 'starting', 'downloading', 'processing_ffmpeg',
  'uploading_telegram', 'completed', 'failed',
]);

function persistWorkspaceJob(job: JobStatus, workspaceId = getWorkspaceId()): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(job.job_id)) throw new Error('Invalid job identifier');
  const jobsDir = path.join(workspaceStoragePaths(workspaceId).logs, 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const target = path.join(jobsDir, `${job.job_id}.json`);
  const temporary = `${target}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(job));
  fs.renameSync(temporary, target);
}

function restoreWorkspaceJobs(workspaceId = getWorkspaceId()): void {
  const jobs = getWorkspaceJobs();
  const jobsDir = path.join(workspaceStoragePaths(workspaceId).logs, 'jobs');
  if (!fs.existsSync(jobsDir)) return;

  for (const fileName of fs.readdirSync(jobsDir).filter((name) => name.endsWith('.json'))) {
    try {
      const fileJobId = fileName.slice(0, -5);
      if (!/^[a-zA-Z0-9_-]+$/.test(fileJobId) || jobs.has(fileJobId)) continue;
      const saved = JSON.parse(fs.readFileSync(path.join(jobsDir, fileName), 'utf-8'));
      if (!saved || saved.job_id !== fileJobId || !VALID_JOB_STATUSES.has(saved.status) ||
          typeof saved.title !== 'string' || typeof saved.media_url !== 'string' ||
          typeof saved.started_at !== 'number') continue;

      const job = saved as JobStatus;
      if (job.status !== 'completed' && job.status !== 'failed') {
        job.status = 'failed';
        job.error = 'The server restarted before this download finished. The download was not resumed; completed files and nonstop queue recovery are managed separately.';
        job.finished_at = Date.now();
        persistWorkspaceJob(job, workspaceId);
        void recordOperationalEvent(ROOT_DIR, { category: 'download', summary: 'Download interrupted by server restart', workspaceId, actionId: job.job_id, phase: 'end', details: { job_id: job.job_id, title: job.title, previous_status: saved.status, outcome: 'interrupted_by_restart', error: job.error } });
      }
      jobs.set(fileJobId, job);
    } catch (error: any) {
      console.warn(`[Workspace] Could not restore job record ${fileName}: ${error.message}`);
    }
  }
}

// Logs are partitioned by a signed, anonymous browser workspace cookie.
// AsyncLocalStorage carries the requesting workspace into background promises
// and Python-runner callbacks without changing the extraction/queue code.
type EngineLog = { timestamp: string; level: 'info' | 'warn' | 'error'; message: string };
const workspaceLogs = new Map<string, EngineLog[]>();
const workspaceContext = new AsyncLocalStorage<string>();
const WORKSPACE_COOKIE_NAME = 'vortex_workspace';
const WORKSPACE_SECRET = process.env.WORKSPACE_SECRET || randomBytes(32).toString('hex');
if (!process.env.WORKSPACE_SECRET) {
  console.warn('[Workspace] WORKSPACE_SECRET is not configured; browser workspace cookies will not survive a server restart. Set a stable random secret in the deployment environment.');
}

function signWorkspaceId(workspaceId: string): string {
  return createHmac('sha256', WORKSPACE_SECRET).update(workspaceId).digest('hex');
}

function isValidWorkspaceCookie(value: string): string | null {
  const separator = value.lastIndexOf('.');
  if (separator < 0) return null;
  const workspaceId = value.slice(0, separator);
  const suppliedSignature = value.slice(separator + 1);
  if (!/^[0-9a-f-]{36}$/i.test(workspaceId) || !/^[0-9a-f]{64}$/i.test(suppliedSignature)) return null;
  const expected = Buffer.from(signWorkspaceId(workspaceId), 'hex');
  const supplied = Buffer.from(suppliedSignature, 'hex');
  return expected.length === supplied.length && timingSafeEqual(expected, supplied) ? workspaceId : null;
}

app.use((req, res, next) => {
  const cookieHeader = req.headers.cookie || '';
  const cookieValue = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${WORKSPACE_COOKIE_NAME}=`))
    ?.slice(WORKSPACE_COOKIE_NAME.length + 1);
  let workspaceId: string | null = null;
  if (cookieValue) {
    try {
      workspaceId = isValidWorkspaceCookie(decodeURIComponent(cookieValue));
    } catch {
      workspaceId = null;
    }
  }

  if (!workspaceId) {
    workspaceId = randomUUID();
    const signature = signWorkspaceId(workspaceId);
    const forwardedProto = req.get('x-forwarded-proto')?.split(',')[0].trim();
    const secure = req.secure || forwardedProto === 'https' ? '; Secure' : '';
    res.append('Set-Cookie', `${WORKSPACE_COOKIE_NAME}=${workspaceId}.${signature}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}`);
  }

  (req as any).workspaceId = workspaceId;
  touchWorkspace(ROOT_DIR, workspaceId);
  workspaceContext.run(workspaceId, next);
});

// Workspace API responses contain private user data. Prevent browsers and
// shared reverse-proxy caches from reusing one workspace's response for another.
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.vary('Cookie');
  next();
});

interface CrawlTask {
  task_id: string;
  status: 'running' | 'completed' | 'failed';
  started_at: number;
  finished_at?: number;
  request?: { urls: string[]; deep_crawl: boolean; max_subpages: number; subpage_offset: number };
  result?: any;
  error?: string;
  resumed_from?: string;
}
const workspaceCrawlTasks = new Map<string, Map<string, CrawlTask>>();
const activeCrawlTaskIds = new Map<string, string>();
function resumeCrawlForWorkspace(workspaceId: string, previousTaskId: string) {
  const tasks = getWorkspaceCrawlTasks(workspaceId);
  const previous = tasks.get(previousTaskId);
  if (!previous) throw new Error('Crawl task not found in this browser workspace.');
  if (!previous.request || !Array.isArray(previous.request.urls) || !previous.request.urls.length) throw new Error('This crawl has no saved request and cannot be resumed.');
  const activeId = activeCrawlTaskIds.get(workspaceId);
  if (activeId && tasks.get(activeId)?.status === 'running') throw new Error('A crawl is already running in this browser workspace.');
  const taskId = 'crawl_' + randomUUID();
  const crawlRequest = { ...previous.request, urls: [...previous.request.urls] };
  const task: CrawlTask = { task_id: taskId, status: 'running', started_at: Date.now(), request: crawlRequest, resumed_from: previous.task_id };
  tasks.set(taskId, task);
  activeCrawlTaskIds.set(workspaceId, taskId);
  persistWorkspaceCrawlTasks(workspaceId);
  void workspaceContext.run(workspaceId, async () => {
    void recordOperationalEvent(ROOT_DIR, { category: 'crawl', summary: 'Saved crawl request replay started', workspaceId, actionId: taskId, phase: 'start', details: { task_id: taskId, resumed_from: previous.task_id, urls: crawlRequest.urls.join(', '), recovery: 'Request replay; exact in-memory crawler position is not available.' } });
    try {
      task.result = await runPythonRunner('scrape-batch', crawlRequest, 0, taskId);
      task.status = 'completed'; task.finished_at = Date.now();
      persistWorkspaceCrawlTasks(workspaceId);
      void recordOperationalEvent(ROOT_DIR, { category: 'crawl', summary: 'Resumed crawl completed', workspaceId, actionId: taskId, phase: 'end', details: { task_id: taskId, resumed_from: previous.task_id, videos_detected: task.result?.total_videos_detected ?? 0 } });
    } catch (error: any) {
      task.status = 'failed'; task.error = error?.message || 'Unknown crawler error'; task.finished_at = Date.now();
      persistWorkspaceCrawlTasks(workspaceId);
      void recordOperationalEvent(ROOT_DIR, { category: 'crawl', summary: 'Resumed crawl failed', workspaceId, actionId: taskId, phase: 'end', details: { task_id: taskId, resumed_from: previous.task_id, error: task.error } });
    } finally {
      if (activeCrawlTaskIds.get(workspaceId) === taskId) activeCrawlTaskIds.delete(workspaceId);
    }
  });
  return { task_id: taskId, resumed_from: previous.task_id, status: 'running' };
}

function crawlTasksFile(workspaceId: string) {
  return path.join(workspaceStoragePaths(workspaceId).logs, 'crawl-tasks.json');
}
function persistWorkspaceCrawlTasks(workspaceId: string) {
  const tasks = workspaceCrawlTasks.get(workspaceId);
  if (!tasks) return;
  const target = crawlTasksFile(workspaceId);
  const temporary = `${target}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(Array.from(tasks.values()), null, 2));
  fs.renameSync(temporary, target);
}
function getWorkspaceCrawlTasks(workspaceId = getWorkspaceId()): Map<string, CrawlTask> {
  let tasks = workspaceCrawlTasks.get(workspaceId);
  if (!tasks) {
    tasks = new Map<string, CrawlTask>();
    const file = crawlTasksFile(workspaceId);
    if (fs.existsSync(file)) {
      try {
        const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
        if (Array.isArray(saved)) {
          for (const item of saved) {
            if (!item || typeof item.task_id !== 'string' || !item.task_id.startsWith('crawl_')) continue;
            const task: CrawlTask = item;
            if (task.status === 'running') {
              task.status = 'failed';
              task.error = 'The server restarted while this crawl was running. Use the browser Scraper Console to replay the saved crawl request; completed download queues remain independently recoverable.';
              task.finished_at = Date.now();
              void recordOperationalEvent(ROOT_DIR, { category: 'crawl', summary: 'Crawl interrupted by server restart; saved request is available to resume', workspaceId, actionId: task.task_id, phase: 'end', details: { task_id: task.task_id, status: 'interrupted_by_restart', command: '/userinfo ' + 'BRW-' + workspaceId.replace(/-/g, '').slice(0, 10).toUpperCase(), recovery: 'POST /api/scrape/resume/' + task.task_id } });
            }
            if (task.status === 'completed' || task.status === 'failed') tasks.set(task.task_id, task);
          }
        }
      } catch (error: any) {
        console.warn(`[Workspace] Could not restore crawl task history for ${workspaceId}: ${error.message}`);
      }
    }
    workspaceCrawlTasks.set(workspaceId, tasks);
    persistWorkspaceCrawlTasks(workspaceId);
  }
  return tasks;
}


function addLog(level: 'info' | 'warn' | 'error', message: string) {
  const entry: EngineLog = {
    timestamp: new Date().toISOString(),
    level,
    message,
  };
  const workspaceId = workspaceContext.getStore() || 'system';
  const logs = workspaceLogs.get(workspaceId) || [];
  logs.push(entry);
  if (logs.length > 300) logs.shift();
  workspaceLogs.set(workspaceId, logs);
  if (/^[0-9a-f-]{36}$/i.test(workspaceId)) {
    try {
      const logFile = path.join(workspaceStoragePaths(workspaceId).logs, 'engine.jsonl');
      fs.appendFileSync(logFile, JSON.stringify(entry) + '\n');
      const stats = fs.statSync(logFile);
      if (stats.size > 2 * 1024 * 1024) {
        const tail = fs.readFileSync(logFile, 'utf8').slice(-1024 * 1024);
        fs.writeFileSync(logFile, tail.slice(tail.indexOf('\\n') + 1));
      }
    } catch (error: any) { console.warn('[Workspace] Could not persist engine log:', error.message); }
  }
}

// Parsed link sessions are private to each anonymous browser workspace.
interface ParsedLinkSession {
  url: string; domain: string; parsedAt: number;
  outputFiles: Set<string>; reportFiles: Set<string>; jobIds: Set<string>;
}
const workspaceParsedLinkSessions = new Map<string, ParsedLinkSession[]>();
function getParsedLinkSessions(workspaceId = getWorkspaceId()): ParsedLinkSession[] {
  let sessions = workspaceParsedLinkSessions.get(workspaceId);
  if (!sessions) { sessions = []; workspaceParsedLinkSessions.set(workspaceId, sessions); }
  return sessions;
}
function registerParsedLink(rawUrl: string): ParsedLinkSession | undefined {
  const cleanUrl = (rawUrl || '').trim();
  if (!cleanUrl) return;
  const workspaceId = getWorkspaceId(), sessions = getParsedLinkSessions(workspaceId);
  let domain = cleanUrl;
  try { domain = new URL(cleanUrl).hostname; } catch {}
  const last = sessions[sessions.length - 1];
  if (last && (last.url === cleanUrl || last.domain === domain)) { last.parsedAt = Date.now(); return last; }
  const session: ParsedLinkSession = { url: cleanUrl, domain, parsedAt: Date.now(), outputFiles: new Set<string>(), reportFiles: new Set<string>(), jobIds: new Set<string>() };
  sessions.push(session);
  addLog('info', `[Storage Manager] Registered parsed website (#${sessions.length}): ${cleanUrl}`);
  void recordOperationalEvent(ROOT_DIR, { category: 'website', summary: 'Browser registered a website for inspection', workspaceId, details: { url: cleanUrl, domain, session_number: sessions.length } });
  if (sessions.length > 2) purgeOlderSessionsData(workspaceId);
  return session;
}
function purgeOlderSessionsData(workspaceId = getWorkspaceId()) {
  const sessions = getParsedLinkSessions(workspaceId);
  if (sessions.length <= 2) return;
  const storage = workspaceStoragePaths(workspaceId);
  const oldSessions = sessions.slice(0, -2), keptSessions = sessions.slice(-2);
  const keptUrls = new Set(keptSessions.map(x => x.url)), keptDomains = new Set(keptSessions.map(x => x.domain));
  let purgedFiles = 0, purgedReports = 0, purgedJobs = 0;
  for (const session of oldSessions) {
    for (const name of session.outputFiles) {
      const target = path.join(storage.downloads, path.basename(name));
      if (fs.existsSync(target)) { try { fs.unlinkSync(target); purgedFiles++; } catch {} }
    }
    for (const name of session.reportFiles) {
      const target = path.join(storage.reports, path.basename(name));
      if (fs.existsSync(target)) { try { fs.unlinkSync(target); purgedReports++; } catch {} }
    }
    for (const id of session.jobIds) {
      getWorkspaceJobs().delete(id); purgedJobs++;
      const target = path.join(storage.logs, 'jobs', `${id}.json`);
      if (fs.existsSync(target)) { try { fs.unlinkSync(target); } catch {} }
    }
  }
  try {
    for (const name of fs.readdirSync(storage.reports).filter(x => x.endsWith('.json'))) {
      const target = path.join(storage.reports, name);
      try {
        const report = JSON.parse(fs.readFileSync(target, 'utf-8'));
        const source = report.site_url || report.page_url || report.source_url || '';
        let keep = Array.from(keptUrls).some(url => source && (source.includes(url) || url.includes(source)));
        if (!keep && source) { try { keep = keptDomains.has(new URL(source).hostname); } catch {} }
        if (!keep && source) {
          if (report.output_filename) {
            const video = path.join(storage.downloads, path.basename(report.output_filename));
            if (fs.existsSync(video)) { try { fs.unlinkSync(video); purgedFiles++; } catch {} }
          }
          const output = typeof report.output_file === 'string' ? path.resolve(report.output_file) : '';
          if (output.startsWith(storage.downloads + path.sep) && fs.existsSync(output)) { try { fs.unlinkSync(output); purgedFiles++; } catch {} }
          fs.unlinkSync(target); purgedReports++;
        }
      } catch {}
    }
  } catch {}
  try {
    const retained = new Set<string>();
    for (const session of keptSessions) for (const name of session.outputFiles) retained.add(path.basename(name));
    for (const name of fs.readdirSync(storage.reports).filter(x => x.endsWith('.json'))) {
      try { const report = JSON.parse(fs.readFileSync(path.join(storage.reports, name), 'utf-8')); if (report.output_filename) retained.add(path.basename(report.output_filename)); } catch {}
    }
    for (const name of fs.readdirSync(storage.downloads)) {
      if (!name.startsWith('.') && !retained.has(name)) { try { fs.unlinkSync(path.join(storage.downloads, name)); purgedFiles++; } catch {} }
    }
  } catch {}
  sessions.splice(0, sessions.length - 2);
  addLog('info', `[Storage Optimization Complete] Purged ${purgedFiles} video files, ${purgedReports} reports, and ${purgedJobs} job logs from this workspace. Only its last 2 parsed links are retained.`);
}

// Active child processes registry for instant termination
interface ActiveProcessEntry {
  id: string;
  proc: any;
  action: string;
  jobId?: string;
  workspaceId: string;
}
const activeProcesses = new Map<string, ActiveProcessEntry>();

// Helper to kill a process tree
function terminateProcessEntry(entry: ActiveProcessEntry) {
  try {
    if (entry.proc && entry.proc.pid) {
      try {
        process.kill(entry.proc.pid, 'SIGKILL');
      } catch {
        // ignore if already exited
      }
      try {
        entry.proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

// Helper to execute Python runner
function runPythonRunner(action: string, payload: any, timeoutMs = 0, actionLogId?: string, options: { disableTelegram?: boolean } = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    if (isShuttingDown) {
      return reject(new Error('Server is shutting down; no new engine jobs will be started.'));
    }
    addLog('info', `Executing runner [${action}]`);
    const storage = workspaceStoragePaths(getWorkspaceId());
    const proc = spawn('python3', ['-m', 'engine.runner', action], {
      cwd: ROOT_DIR, stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        SCRAPLING_DOWNLOADS_DIR: storage.downloads,
        SCRAPLING_REPORTS_DIR: storage.reports,
        SCRAPLING_LOGS_DIR: storage.logs,
        // Respect a securely mounted deployment cookie file first; otherwise
        // use the workspace-local file location for per-workspace sessions.
        YTDLP_COOKIES_FILE: process.env.YTDLP_COOKIES_FILE || path.join(storage.root, 'youtube-cookies.txt'),
        SCRAPLING_SETTINGS_FILE: workspaceSettingsFile(getWorkspaceId()),
        TELEGRAM_BOT_TOKEN: options.disableTelegram ? '' : (process.env.TELEGRAM_BOT_TOKEN || ''),
        // Preserve the deployment media archive while keeping the legacy
        // TELEGRAM_CHAT_ID out of workspace-scoped Python defaults.
        TELEGRAM_BACKUP_CHAT_ID: options.disableTelegram ? '' : (process.env.TELEGRAM_BACKUP_CHAT_ID || process.env.TELEGRAM_CHAT_ID || ''),
        TELEGRAM_CHAT_ID: '', TELEGRAM_API_ID: '',
        TELEGRAM_API_HASH: '', TELEGRAM_THREAD_ID: '', AUTO_UPLOAD_TELEGRAM: 'false',
        LOG_TELEGRAM_BOT_TOKEN: process.env.LOG_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '',
        LOG_TELEGRAM_CHAT_ID: process.env.LOG_TELEGRAM_CHAT_ID || '',
      },
    });

    const workspaceId = getWorkspaceId();
    const progressJobId = typeof payload?.job_id === 'string' ? payload.job_id : '';
    const progressFile = progressJobId
      ? path.join(workspaceStoragePaths(workspaceId).logs, 'jobs', progressJobId + '.json')
      : '';
    // Mirror the Python runner's atomic progress checkpoint into the in-memory
    // job returned by /api/jobs while the transfer is still active.
    const progressSyncTimer = progressFile ? setInterval(() => {
      try {
        if (!fs.existsSync(progressFile)) return;
        const savedProgress = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
        const trackedJob = workspaceJobs.get(workspaceId)?.get(progressJobId);
        if (trackedJob && savedProgress?.job_id === progressJobId) {
          Object.assign(trackedJob, savedProgress);
        }
      } catch {
        // Ignore transient reads while the Python runner replaces its JSON file.
      }
    }, 400) : undefined;
    progressSyncTimer?.unref?.();

    const runId = `${action}_${Date.now()}_${Math.random()}`;
    const entry: ActiveProcessEntry = {
      id: runId,
      proc,
      action,
      jobId: payload?.job_id,
      workspaceId: getWorkspaceId(),
    };
    activeProcesses.set(runId, entry);

    let stdoutData = '';
    let stderrData = '';
    let isTerminated = false;
    let timedOut = false;
    const timeoutHandle = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          addLog('error', 'Runner [' + action + '] exceeded its ' + Math.round(timeoutMs / 1000) + ' second time limit; stopping it.');
          try { proc.kill('SIGKILL'); } catch { /* already exited */ }
        }, timeoutMs)
      : undefined;

    proc.stdout.on('data', (chunk) => {
      stdoutData += chunk.toString();
    });

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderrData += text;
      text.split('\n').forEach((line: string) => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('Deprecated Feature')) {
          addLog('info', `[PyEngine] ${trimmed}`);
          if (actionLogId) appendOperationalDetail(ROOT_DIR, actionLogId, `[PyEngine] ${trimmed}`);
        }
      });
    });

    proc.on('close', (code, signal) => {
      if (progressSyncTimer) clearInterval(progressSyncTimer);
      activeProcesses.delete(runId);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (timedOut) {
        return reject(new Error('Test operation timed out after ' + Math.round(timeoutMs / 1000) + ' seconds. Check the engine logs and try again.'));
      }

      if (signal === 'SIGKILL' || signal === 'SIGTERM' || isTerminated) {
        addLog('warn', `Runner [${action}] terminated by user request`);
        return reject(new Error('Process terminated by user request'));
      }

      if (code !== 0 && !stdoutData.trim()) {
        addLog('error', `Runner [${action}] failed with code ${code}: ${stderrData}`);
        return reject(new Error(stderrData || `Runner exited with code ${code}`));
      }

      // Find JSON line from stdout
      try {
        const lines = stdoutData.trim().split('\n');
        let parsed: any = null;
        for (let i = lines.length - 1; i >= 0; i--) {
          const l = lines[i].trim();
          if (l.startsWith('{') && l.endsWith('}')) {
            try {
              parsed = JSON.parse(l);
              break;
            } catch {
              // continue
            }
          }
        }

        if (parsed !== null) {
          resolve(parsed);
        } else {
          resolve(JSON.parse(stdoutData.trim()));
        }
      } catch (err: any) {
        addLog('error', `Failed to parse Python JSON output: ${err.message}. Raw: ${stdoutData}`);
        reject(new Error(`Failed to parse engine output: ${stdoutData.slice(0, 200)}`));
      }
    });

    proc.stdin.write(JSON.stringify(payload));
    proc.stdin.end();
  });
}

// Nonstop Auto-pilot Download Queue — isolated per anonymous browser workspace.
interface QueueItem {
  media_url: string;
  title: string;
  format_id?: string;
}

interface NonstopQueueState {
  is_running: boolean;
  total_items: number;
  current_index: number;
  current_title: string;
  completed_count: number;
  failed_count: number;
  pending_items: QueueItem[];
}

type QueueRestoreStatus = 'idle' | 'restoring' | 'success' | 'cancelled' | 'error';
interface QueueRuntime {
  state: NonstopQueueState;
  currentItem: QueueItem | null;
  queuedUrlKeys: Set<string>;
  saveChain: Promise<void>;
  latestQueueMutationAt: number;
  lastRemoteSaveAt: number;
  lastRemoteSaveError: string | null;
  restoreStatus: QueueRestoreStatus;
  restoreMessage: string;
  restoreController: AbortController | null;
  restoreNoticeUntil: number;
  restoreCompleted: boolean;
  workerActive: boolean;
  dispatchScheduled: boolean;
  restorePromise: Promise<void> | null;
  backupRetryTimer: ReturnType<typeof setTimeout> | null;
}
const queueRuntimes = new Map<string, QueueRuntime>();
const queueRunIds = new Map<string, string>();
let queueStorageWarningShown = false;

function createQueueRuntime(): QueueRuntime {
  return {
    state: { is_running: false, total_items: 0, current_index: 0, current_title: '', completed_count: 0, failed_count: 0, pending_items: [] },
    currentItem: null,
    queuedUrlKeys: new Set<string>(),
    saveChain: Promise.resolve(),
    latestQueueMutationAt: 0,
    lastRemoteSaveAt: 0,
    lastRemoteSaveError: null,
    restoreStatus: 'idle',
    restoreMessage: '',
    restoreController: null,
    restoreNoticeUntil: 0,
    restoreCompleted: false,
    workerActive: false,
    dispatchScheduled: false,
    restorePromise: null,
    backupRetryTimer: null,
  };
}
function getQueueRuntime(workspaceId = getWorkspaceId()): QueueRuntime {
  let runtime = queueRuntimes.get(workspaceId);
  if (!runtime) {
    runtime = createQueueRuntime();
    queueRuntimes.set(workspaceId, runtime);
  }
  return runtime;
}
function queueItemKey(mediaUrl: string): string {
  const raw = String(mediaUrl || '').trim();
  try { const parsed = new URL(raw); parsed.hash = ''; parsed.hostname = parsed.hostname.toLowerCase(); return parsed.toString(); }
  catch { return raw; }
}
function queueWorkspaceRowId(workspaceId: string): string {
  return `ws_${workspaceId}`;
}
function queueCheckpointPath(workspaceId: string): string {
  return path.join(LOGS_DIR, `nonstop-queue-${workspaceId}.json`);
}

function getSupabaseQueueConfig() {
  const rawValue = (process.env.SUPABASE_URL || '').trim();
  const rawUrl = rawValue.replace(/^["']|["']$/g, '').trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!rawUrl || !key) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') throw new Error('SUPABASE_URL must use https://.');
    const dashboardProject = parsed.pathname.match(/^\/dashboard\/project\/([a-z0-9]+)(?:\/|$)/i);
    if ((parsed.hostname === 'supabase.com' || parsed.hostname === 'www.supabase.com') && dashboardProject) {
      parsed.hostname = `${dashboardProject[1]}.supabase.co`;
      parsed.pathname = '';
    } else {
      const isProjectHost = /^[a-z0-9-]+\.supabase\.co$/i.test(parsed.hostname);
      const normalizedPath = parsed.pathname.replace(/\/+$/, '').replace(/(?:\/rest\/v1)+$/i, '');
      if (!isProjectHost || normalizedPath) {
        throw new Error('Use the Supabase Project URL, e.g. https://<project-ref>.supabase.co. A trailing slash or /rest/v1 is also accepted.');
      }
      parsed.pathname = '';
    }
    parsed.search = '';
    parsed.hash = '';
    return { url: parsed.origin, key };
  } catch (err: any) {
    if (!queueStorageWarningShown) { queueStorageWarningShown = true; addLog('error', `Invalid Supabase URL: ${err.message}`); }
    return null;
  }
}

function persistNonstopQueueState(workspaceId = getWorkspaceId(), forceResume = false): Promise<void> {
  const runtime = getQueueRuntime(workspaceId);
  const queue = runtime.state;
  const state = {
    is_running: forceResume ? (queue.pending_items.length > 0 || Boolean(runtime.currentItem)) : queue.is_running,
    total_items: queue.total_items,
    current_index: queue.current_index,
    completed_count: queue.completed_count,
    failed_count: queue.failed_count,
    pending_items: [...queue.pending_items],
    current_item: runtime.currentItem,
    queue_action_id: queueRunIds.get(workspaceId) || null,
    queue_item_keys: Array.from(runtime.queuedUrlKeys),
    saved_at: Date.now(),
  };
  runtime.latestQueueMutationAt = state.saved_at;
  runtime.saveChain = runtime.saveChain.then(async () => {
    const checkpoint = queueCheckpointPath(workspaceId);
    const tempFile = `${checkpoint}.tmp`;
    try {
      fs.writeFileSync(tempFile, JSON.stringify(state), 'utf-8');
      fs.renameSync(tempFile, checkpoint);
    } catch (err: any) {
      addLog('error', `Could not persist local nonstop queue checkpoint: ${err.message}`);
      try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch {}
    }

    const config = getSupabaseQueueConfig();
    if (!config) {
      runtime.lastRemoteSaveError = 'Supabase queue backup is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.';
      if (!queueStorageWarningShown) {
        queueStorageWarningShown = true;
        addLog('error', `${runtime.lastRemoteSaveError} Queue processing is paused until durable backup is available.`);
      }
      // Keep retrying so a temporarily missing or late-injected configuration
      // can recover without requiring another browser action or queue submission.
      scheduleQueueBackupRetry(workspaceId);
      return;
    }

    const rowId = queueWorkspaceRowId(workspaceId);
    let lastError = 'Unknown Supabase backup error';
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await fetch(`${config.url}/rest/v1/vortex_queue_state?on_conflict=id`, {
          method: 'POST',
          headers: {
            apikey: config.key,
            Authorization: `Bearer ${config.key}`,
            'Content-Type': 'application/json',
            Prefer: 'resolution=merge-duplicates,return=representation',
          },
          body: JSON.stringify({ id: rowId, state, updated_at: new Date().toISOString() }),
          signal: AbortSignal.timeout(12_000),
        });
        if (!response.ok) {
          const detail = await response.text();
          throw new Error(`Supabase returned HTTP ${response.status}: ${detail.slice(0, 300)}`);
        }
        const persistedRows = await response.json() as Array<{ id?: string; state?: any }>;
        if (!Array.isArray(persistedRows) || !persistedRows.some((row) => row.id === rowId && row.state?.saved_at === state.saved_at)) {
          throw new Error('Supabase did not return the exact queue checkpoint that was just written.');
        }
        runtime.lastRemoteSaveAt = Math.max(runtime.lastRemoteSaveAt, state.saved_at);
        runtime.lastRemoteSaveError = null;
        if (runtime.backupRetryTimer) { clearTimeout(runtime.backupRetryTimer); runtime.backupRetryTimer = null; }
        return;
      } catch (err: any) {
        lastError = err?.name === 'TimeoutError' ? 'Supabase queue backup timed out after 12 seconds.' : err.message;
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 700));
      }
    }
    runtime.lastRemoteSaveError = lastError;
    addLog('error', `Supabase queue backup failed after 3 attempts; queue processing is paused to avoid losing pending downloads on Koyeb restart: ${lastError}`);
    scheduleQueueBackupRetry(workspaceId);
  });
  return runtime.saveChain;
}


function scheduleQueueBackupRetry(workspaceId: string): void {
  const runtime = getQueueRuntime(workspaceId);
  if (runtime.backupRetryTimer || isShuttingDown || !runtime.state.is_running || runtime.state.pending_items.length === 0 && !runtime.currentItem) return;
  runtime.backupRetryTimer = setTimeout(async () => {
    runtime.backupRetryTimer = null;
    if (isShuttingDown || !runtime.state.is_running) return;
    await persistNonstopQueueState(workspaceId);
    if (runtime.lastRemoteSaveAt >= runtime.latestQueueMutationAt && runtime.state.pending_items.length > 0 && !runtime.workerActive) {
      addLog('info', 'Supabase queue checkpoint is now confirmed; automatically resuming nonstop downloads.');
      void processNextNonstopItem(workspaceId);
    } else if (runtime.state.is_running) {
      scheduleQueueBackupRetry(workspaceId);
    }
  }, 20_000);
  runtime.backupRetryTimer.unref?.();
}

async function restoreNonstopQueueState(workspaceId: string): Promise<void> {
  const runtime = getQueueRuntime(workspaceId);
  if (runtime.restoreStatus === 'success' || runtime.restoreStatus === 'error' || (runtime.restoreStatus as QueueRestoreStatus) === 'cancelled') return;
  if (runtime.restorePromise) return runtime.restorePromise;
  let restoreTimeout: ReturnType<typeof setTimeout> | undefined;
  runtime.restorePromise = (async () => {
    let saved: any = null;
    let restoreSource = 'none';
    const config = getSupabaseQueueConfig();
    runtime.restoreController = new AbortController();
    runtime.restoreStatus = 'restoring';
    runtime.restoreMessage = 'Restoring your private queue from the database, please wait…';
    restoreTimeout = setTimeout(() => {
      if (runtime.restoreStatus === 'restoring') runtime.restoreController?.abort();
    }, 12_000);

    if (config) {
      try {
        const rowId = queueWorkspaceRowId(workspaceId);
        const response = await fetch(`${config.url}/rest/v1/vortex_queue_state?id=eq.${encodeURIComponent(rowId)}&select=state`, {
          headers: { apikey: config.key, Authorization: `Bearer ${config.key}` },
          signal: runtime.restoreController.signal,
        });
        if (!response.ok) throw new Error(`Supabase returned HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
        const rows = await response.json() as Array<{ state?: any }>;
        if (Array.isArray(rows) && rows[0]?.state) {
          saved = rows[0].state;
          restoreSource = 'supabase';
          addLog('info', 'Loaded this browser workspace queue checkpoint from Supabase.');
        } else {
          // Never auto-assign the old shared queue to an anonymous browser.
          // Detect it only so the UI can explain why the workspace row is empty.
          const legacyResponse = await fetch(`${config.url}/rest/v1/vortex_queue_state?id=eq.main&select=id`, {
            headers: { apikey: config.key, Authorization: `Bearer ${config.key}` },
            signal: runtime.restoreController.signal,
          });
          if (legacyResponse.ok) {
            const legacyRows = await legacyResponse.json() as Array<{ id?: string }>;
            if (Array.isArray(legacyRows) && legacyRows.some((row) => row.id === 'main')) {
              restoreSource = 'legacy-main-available';
              addLog('warn', 'A legacy shared queue exists in Supabase, but it has not been assigned to this browser workspace. Use the one-time owner-authorized legacy queue claim.');
            }
          }
        }
      } catch (err: any) {
        if ((runtime.restoreStatus as QueueRestoreStatus) === 'cancelled') return;
        runtime.restoreStatus = 'error';
        runtime.restoreMessage = err?.name === 'AbortError'
          ? 'Could not restore your queue: database request timed out after 12 seconds.'
          : `Could not restore your queue from database: ${err.message}`;
        addLog('error', runtime.restoreMessage);
      }
    } else {
      runtime.restoreStatus = 'error';
      runtime.restoreMessage = 'Supabase is not configured. Check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.';
    }
    clearTimeout(restoreTimeout);

    if (!saved && (runtime.restoreStatus as QueueRestoreStatus) !== 'cancelled') {
      try {
        const checkpoint = queueCheckpointPath(workspaceId);
        if (fs.existsSync(checkpoint)) {
          saved = JSON.parse(fs.readFileSync(checkpoint, 'utf-8'));
          restoreSource = 'local';
          addLog('warn', 'Restored this browser workspace queue from its local checkpoint; this fallback does not survive instance replacement.');
        }
      } catch (err: any) {
        addLog('error', `Could not restore local workspace queue checkpoint: ${err.message}`);
      }
    }
    if ((runtime.restoreStatus as QueueRestoreStatus) === 'cancelled') return;
    if (saved) {
      if (typeof saved.queue_action_id === 'string' && saved.queue_action_id) queueRunIds.set(workspaceId, saved.queue_action_id);
      const pending = Array.isArray(saved.pending_items) ? saved.pending_items : [];
      const interrupted = saved.current_item && typeof saved.current_item.media_url === 'string' ? [saved.current_item] : [];
      runtime.state.pending_items = [...interrupted, ...pending].filter((item: any) => item && typeof item.media_url === 'string' && item.media_url.trim());
      runtime.state.total_items = Number(saved.total_items) || runtime.state.pending_items.length;
      runtime.state.current_index = Number(saved.current_index) || 0;
      runtime.state.completed_count = Number(saved.completed_count) || 0;
      runtime.state.failed_count = Number(saved.failed_count) || 0;
      runtime.state.current_title = '';
      runtime.currentItem = null;
      runtime.queuedUrlKeys = new Set(Array.isArray(saved.queue_item_keys) ? saved.queue_item_keys.filter((key: any) => typeof key === 'string') : [...interrupted, ...runtime.state.pending_items].map((item: any) => queueItemKey(item.media_url)));
      runtime.state.is_running = runtime.state.pending_items.length > 0;
      if (runtime.state.pending_items.length) addLog('warn', `Recovered ${runtime.state.pending_items.length} unfinished download(s) for this browser workspace; automatic resume is enabled.`);
      // A local checkpoint is still a valid recovery source when Supabase is
      // temporarily unavailable or not configured.
      runtime.restoreStatus = 'success';
    }
    if (runtime.restoreStatus !== 'error') {
      runtime.restoreStatus = 'success';
      runtime.restoreMessage = saved
        ? `Your queue was restored from ${restoreSource}. ${runtime.state.pending_items.length} unfinished download(s) recovered.`
        : restoreSource === 'legacy-main-available'
          ? 'No queue was saved for this browser workspace. A legacy shared queue exists in Supabase but was not auto-assigned for privacy; use the one-time legacy queue claim from the original owner browser.'
          : 'No workspace-specific queue row was found in Supabase or the local checkpoint. If you expected unfinished downloads, check that this browser kept its workspace cookie and that WORKSPACE_SECRET has not changed.';
      runtime.restoreNoticeUntil = Date.now() + 45_000;
    }
    runtime.restoreCompleted = true;
    void recordOperationalEvent(ROOT_DIR, { category: 'queue-restore', summary: runtime.restoreStatus === 'success' ? 'Browser queue restore finished successfully' : 'Browser queue restore failed', workspaceId, details: { source: restoreSource, restore_status: runtime.restoreStatus, pending_items: runtime.state.pending_items.length, completed_count: runtime.state.completed_count, failed_count: runtime.state.failed_count, current_item_requeued: Boolean(saved?.current_item), message: runtime.restoreMessage } });
  })().finally(() => {
    if ((runtime.restoreStatus as QueueRestoreStatus) === 'cancelled') runtime.restoreCompleted = true;
    if (restoreTimeout) clearTimeout(restoreTimeout);
    runtime.restoreController = null;
    runtime.restorePromise = null;
  });
  return runtime.restorePromise;
}

async function ensureQueueRestored(workspaceId = getWorkspaceId()): Promise<void> {
  const runtime = getQueueRuntime(workspaceId);
  if (!runtime.restoreCompleted) {
    await restoreNonstopQueueState(workspaceId);
  }
  if (runtime.restoreStatus === 'success' && runtime.state.pending_items.length > 0 && !runtime.workerActive && !runtime.dispatchScheduled && !isShuttingDown) {
    runtime.state.is_running = true;
    await persistNonstopQueueState(workspaceId);
    if (runtime.lastRemoteSaveAt >= runtime.latestQueueMutationAt) {
      void processNextNonstopItem(workspaceId);
    } else {
      addLog('error', `Recovered queue is waiting for a verified Supabase backup before resuming: ${runtime.lastRemoteSaveError || 'checkpoint not confirmed'}`);
    }
  }
}

async function processNextNonstopItem(workspaceId: string): Promise<void> {
  const runtime = getQueueRuntime(workspaceId);
  if (runtime.workerActive) return;
  runtime.dispatchScheduled = false;
  runtime.workerActive = true;

  return workspaceContext.run(workspaceId, async () => {
    try {
      const queue = runtime.state;
      if (!queue.is_running || queue.pending_items.length === 0) {
        queue.is_running = false;
        queue.current_title = '';
        await persistNonstopQueueState(workspaceId);
        addLog('info', `Nonstop queue finished: ${queue.completed_count} completed, ${queue.failed_count} failed.`);
        const completedRunId = queueRunIds.get(workspaceId);
        if (completedRunId) {
          void recordOperationalEvent(ROOT_DIR, { category: 'queue', summary: 'Browser nonstop queue completed', workspaceId, actionId: completedRunId, phase: 'end', details: { completed_count: queue.completed_count, failed_count: queue.failed_count, pending_count: 0, outcome: queue.failed_count > 0 ? 'completed_with_failures' : 'completed' } });
          queueRunIds.delete(workspaceId);
        }
        runtime.queuedUrlKeys.clear();
        await persistNonstopQueueState(workspaceId);
        return;
      }

      const item = queue.pending_items.shift()!;
      runtime.currentItem = item;
      queue.current_index++;
      queue.current_title = item.title;
      await persistNonstopQueueState(workspaceId);
      if (runtime.lastRemoteSaveAt < runtime.latestQueueMutationAt) {
        // Do not start the Python downloader until the in-flight item is safely
        // represented in the remote checkpoint. Put it back so status polling
        // can retry the backup and resume without losing or duplicating it.
        queue.pending_items.unshift(item);
        queue.current_index = Math.max(0, queue.current_index - 1);
        queue.current_title = '';
        runtime.currentItem = null;
        queue.is_running = true;
        addLog('error', `Download dispatch paused because the in-flight queue checkpoint was not confirmed: ${runtime.lastRemoteSaveError || 'checkpoint not confirmed'}`);
        await persistNonstopQueueState(workspaceId);
        return;
      }

      const job_id = `dl_${randomUUID()}`;
      const cleanTitle = item.title || 'video';
      const job: JobStatus = {
        job_id, title: cleanTitle, media_url: item.media_url, format_id: item.format_id,
        status: 'queued', progress_percent: 0, speed_mbps: 0, eta_seconds: 0,
        total_bytes: 0, started_at: Date.now(),
      };
      getWorkspaceJobs().set(job_id, job);
      persistWorkspaceJob(job, workspaceId);
      addLog('info', `[Nonstop Queue ${queue.current_index}/${queue.total_items}] Downloading: ${cleanTitle}`);
      void recordOperationalEvent(ROOT_DIR, { category: 'download', summary: 'Nonstop queue item started', workspaceId, actionId: job_id, phase: 'start', details: { job_id, title: cleanTitle, position: `${queue.current_index}/${queue.total_items}`, source_url: item.media_url } });

      try {
        job.status = 'downloading';
        persistWorkspaceJob(job, workspaceId);
        const result = await runPythonRunner('download-job', {
          job_id, media_url: item.media_url, title: cleanTitle, format_id: item.format_id,
        }, 0, job_id);
        if (!queue.is_running) {
          job.status = 'failed'; job.error = 'Halted by user or owner'; job.finished_at = Date.now();
        } else if (result.status === 'completed') {
          job.status = 'completed';
          job.progress_percent = 100;
          job.output_filename = result.output_filename;
          job.output_path = result.output_file;
          job.total_bytes = result.file_size_bytes || 0;
          job.telegram_uploaded = Boolean(result.telegram_uploaded);
          job.telegram_error = result.telegram_result?.error || undefined;
          job.finished_at = Date.now();
          queue.completed_count++;
          addLog('info', `[Nonstop Queue] Finished MP4: ${result.output_filename}`);
          const currentSession = getParsedLinkSessions()[getParsedLinkSessions().length - 1];
          if (currentSession && result.output_filename) {
            currentSession.outputFiles.add(result.output_filename);
            currentSession.jobIds.add(job_id);
            currentSession.reportFiles.add(`${job_id}.json`);
          }
          if (result.telegram_uploaded) addLog('info', `[Nonstop Queue] Telegram upload completed for: ${cleanTitle}`);
          else if (result.telegram_result?.error) addLog('warn', `[Nonstop Queue] Telegram upload warning: ${result.telegram_result.error}`);
        } else {
          job.status = 'failed';
          job.error = result.error || 'Download failed in Python engine';
          job.finished_at = Date.now();
          queue.failed_count++;
          addLog('error', `[Nonstop Queue] Item failed: ${job.error}`);
        }
      } catch (err: any) {
        if (!queue.is_running) {
          job.status = 'failed'; job.error = 'Halted by user or owner'; job.finished_at = Date.now();
        } else {
          job.status = 'failed'; job.error = err.message; job.finished_at = Date.now();
          queue.failed_count++;
          addLog('error', `[Nonstop Queue] Item error: ${err.message}`);
        }
      }

      persistWorkspaceJob(job, workspaceId);
      void recordOperationalEvent(ROOT_DIR, { category: 'download', summary: 'Nonstop queue item ended', workspaceId, actionId: job_id, phase: 'end', details: { job_id, title: cleanTitle, status: job.status, error: job.error || null, output_filename: job.output_filename || null, duration_ms: job.finished_at ? job.finished_at - job.started_at : null } });
      runtime.currentItem = null;
      if (queue.is_running && queue.pending_items.length === 0) {
        queue.is_running = false; queue.current_title = '';
        addLog('info', `Nonstop queue completed: ${queue.completed_count} completed, ${queue.failed_count} failed.`);
        const completedRunId = queueRunIds.get(workspaceId);
        if (completedRunId) {
          void recordOperationalEvent(ROOT_DIR, { category: 'queue', summary: 'Browser nonstop queue completed', workspaceId, actionId: completedRunId, phase: 'end', details: { completed_count: queue.completed_count, failed_count: queue.failed_count, pending_count: 0, outcome: 'completed' } });
          queueRunIds.delete(workspaceId);
        }
        runtime.queuedUrlKeys.clear();
      }
      await persistNonstopQueueState(workspaceId);
    } finally {
      runtime.workerActive = false;
      if (runtime.state.is_running && runtime.state.pending_items.length > 0 && runtime.lastRemoteSaveAt >= runtime.latestQueueMutationAt && !isShuttingDown && !runtime.dispatchScheduled) {
        runtime.dispatchScheduled = true;
        setTimeout(() => { runtime.dispatchScheduled = false; void processNextNonstopItem(workspaceId); }, 500);
      }
    }
  });
}

// -------------------------------------------------------------
// API Endpoints
// -------------------------------------------------------------

// 1. Settings
app.get('/api/settings', (req, res) => {
  try {
    let settings = {
      telegram_bot_token: '',
      telegram_chat_id: '',
      telegram_api_id: '',
      telegram_api_hash: '',
      telegram_thread_id: '',
      auto_upload_telegram: false,
      max_concurrent_downloads: 3,
      max_crawl_videos: 40,
      default_resolution: 'best',
    };

    const settingsFile = workspaceSettingsFile();
    if (fs.existsSync(settingsFile)) {
      const fileData = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
      settings = { ...settings, ...fileData };
    }
    const safeSettings = {
  ...settings,
  telegram_bot_token: '',
  telegram_api_hash: '',
  telegram_credentials_configured: Boolean(
    settings.telegram_bot_token && settings.telegram_chat_id
  )
};

res.json({ success: true, settings: safeSettings });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/settings', (req, res) => {
  try {
    const newSettings = { ...(req.body || {}) };

    let current: any = {};
    const settingsFile = workspaceSettingsFile();
    if (fs.existsSync(settingsFile)) {
      current = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    }
    const merged = { ...current, ...newSettings };
    // Secret values are intentionally omitted from GET responses. Preserve the
    // stored credential when the UI submits an unchanged blank secret field.
    for (const secretKey of ['telegram_bot_token', 'telegram_api_hash'] as const) {
      if (typeof newSettings[secretKey] !== 'string' || newSettings[secretKey].length === 0) {
        if (current[secretKey]) merged[secretKey] = current[secretKey];
      }
    }
    fs.writeFileSync(settingsFile, JSON.stringify(merged, null, 2));
    addLog('info', 'Updated configuration settings');
    void recordOperationalEvent(ROOT_DIR, { category: 'settings', summary: 'Browser updated workspace settings', workspaceId: getWorkspaceId(), details: { telegram_bot_supplied: Boolean(merged.telegram_bot_token), telegram_channel_supplied: Boolean(merged.telegram_chat_id), telegram_pair_complete: Boolean(merged.telegram_bot_token && merged.telegram_chat_id), auto_upload_telegram: Boolean(merged.auto_upload_telegram), max_concurrent_downloads: merged.max_concurrent_downloads, default_resolution: merged.default_resolution } });
    if (merged.telegram_chat_id) void ensureWorkspaceTelegramInvite(ROOT_DIR, getWorkspaceId());
   const safeSettings = {
  ...merged,
  telegram_bot_token: '',
  telegram_api_hash: '',
  telegram_credentials_configured: Boolean(
    merged.telegram_bot_token && merged.telegram_chat_id
  )
};

res.json({ success: true, settings: safeSettings });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Dedicated "Test Website"
app.post('/api/test-website', async (req, res) => {
  const { url, telegram_bot_token, telegram_chat_id, max_subpages, subpage_offset } = req.body;
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ success: false, error: 'Target URL is required' });
  }

  // Register link session and auto-purge older remaining data if > 2 separate links
  registerParsedLink(url.trim());

  addLog('info', `Testing website deep inspection on: ${url}`);
  const testActionId = 'test_' + randomUUID();
  const workspaceId = getWorkspaceId();
  void recordOperationalEvent(ROOT_DIR, { category: 'website-test', summary: 'Website inspection test started', workspaceId, actionId: testActionId, phase: 'start', details: { url, max_subpages: max_subpages ?? 20, subpage_offset: subpage_offset || 0 } });
  try {
    const result = await runPythonRunner('test-website', {
      url: url.trim(),
      telegram_bot_token,
      telegram_chat_id,
      max_subpages: max_subpages !== undefined ? max_subpages : 20,
      subpage_offset: subpage_offset || 0,
    }, 180000, testActionId);
    void recordOperationalEvent(ROOT_DIR, { category: 'website-test', summary: 'Website inspection test ended', workspaceId, actionId: testActionId, phase: 'end', details: { success: Boolean(result?.success), detected_videos: result?.inspection?.videos?.length ?? 0 } });
    res.json(result);
  } catch (err: any) {
    addLog('error', `Test website failed: ${err.message}`);
    void recordOperationalEvent(ROOT_DIR, { category: 'website-test', summary: 'Website inspection test failed', workspaceId, actionId: testActionId, phase: 'end', details: { error: err.message } });
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Batch Scrape & Deep Website Crawl
// Background execution prevents Koyeb/reverse-proxy request timeouts on long crawls.
app.post('/api/scrape', (req, res) => {
  const { urls, deep_crawl, max_subpages, subpage_offset } = req.body;
  if (!Array.isArray(urls) || urls.length === 0) {
    return res.status(400).json({ success: false, error: 'A list of URLs is required' });
  }
  const workspaceId = getWorkspaceId();
  const crawlTasks = getWorkspaceCrawlTasks(workspaceId);
  const activeCrawlTaskId = activeCrawlTaskIds.get(workspaceId);
  if (activeCrawlTaskId) {
    const active = crawlTasks.get(activeCrawlTaskId);
    if (active?.status === 'running') {
      return res.status(409).json({ success: false, error: 'A crawl is already running in this browser workspace. Wait for it to finish before starting another URL.' });
    }
    activeCrawlTaskIds.delete(workspaceId);
  }
  const cleanUrls = urls.filter((u: any) => typeof u === 'string' && u.trim()).map((u: string) => u.trim());
  if (!cleanUrls.length) return res.status(400).json({ success: false, error: 'A valid URL is required' });

  for (const u of cleanUrls) registerParsedLink(u);
  const taskId = `crawl_${randomUUID()}`;
  const crawlRequest = {
    urls: cleanUrls,
    deep_crawl: deep_crawl !== false,
    max_subpages: max_subpages !== undefined ? Number(max_subpages) : 100,
    subpage_offset: Number(subpage_offset) || 0,
  };
  const task: CrawlTask = { task_id: taskId, status: 'running', started_at: Date.now(), request: crawlRequest };
  crawlTasks.set(taskId, task);
  activeCrawlTaskIds.set(workspaceId, taskId);
  persistWorkspaceCrawlTasks(workspaceId);
  addLog('info', `Queued background crawl [${taskId}] for ${cleanUrls.length} URL(s)`);
  void recordOperationalEvent(ROOT_DIR, { category: 'crawl', summary: 'Browser started a crawl task', workspaceId, actionId: taskId, phase: 'start', details: { task_id: taskId, urls: cleanUrls.join(', '), deep_crawl: crawlRequest.deep_crawl, max_subpages: crawlRequest.max_subpages, subpage_offset: crawlRequest.subpage_offset } });
  res.status(202).json({ success: true, task_id: taskId, status: 'running' });

  void (async () => {
    try {
      addLog('info', `Starting deep inspection of ${cleanUrls.length} URL(s) (Offset: ${subpage_offset || 0}, Max Subpages: ${max_subpages ?? 100}, Deep Crawl: ${deep_crawl ?? true})`);
      task.result = await runPythonRunner('scrape-batch', crawlRequest, 0, taskId);
      task.status = 'completed';
      task.finished_at = Date.now();
      persistWorkspaceCrawlTasks(workspaceId);
      addLog('info', `Background crawl [${taskId}] completed: ${task.result?.total_videos_detected ?? 0} video(s) detected`);
      void recordOperationalEvent(ROOT_DIR, { category: 'crawl', summary: 'Browser crawl task completed', workspaceId, actionId: taskId, phase: 'end', details: { task_id: taskId, status: task.status, videos_detected: task.result?.total_videos_detected ?? 0, duration_ms: task.finished_at! - task.started_at } });
    } catch (err: any) {
      task.status = 'failed';
      task.error = err?.message || 'Unknown crawler error';
      task.finished_at = Date.now();
      persistWorkspaceCrawlTasks(workspaceId);
      addLog('error', `Background crawl [${taskId}] failed: ${task.error}`);
      void recordOperationalEvent(ROOT_DIR, { category: 'crawl', summary: 'Browser crawl task failed', workspaceId, actionId: taskId, phase: 'end', details: { task_id: taskId, status: task.status, error: task.error, duration_ms: task.finished_at! - task.started_at } });
    } finally {
      if (activeCrawlTaskIds.get(workspaceId) === taskId) activeCrawlTaskIds.delete(workspaceId);
      const expiry = Date.now() - 30 * 60 * 1000;
      for (const [id, oldTask] of crawlTasks.entries()) {
        if (oldTask.finished_at && oldTask.finished_at < expiry) crawlTasks.delete(id);
      }
      persistWorkspaceCrawlTasks(workspaceId);
    }
  })();
});

app.post('/api/scrape/resume/:id', (req, res) => {
  try {
    const resumed = resumeCrawlForWorkspace(getWorkspaceId(), req.params.id);
    addLog('info', 'Resuming saved crawl request ' + req.params.id + ' as ' + resumed.task_id);
    res.status(202).json({ success: true, ...resumed });
  } catch (error: any) {
    const status = /not found/i.test(error.message) ? 404 : 409;
    res.status(status).json({ success: false, error: error.message });
  }
});

app.get('/api/scrape/tasks', (_req, res) => {
  const tasks = Array.from(getWorkspaceCrawlTasks().values())
    .sort((a, b) => b.started_at - a.started_at)
    .slice(0, 20);
  res.json({ success: true, tasks });
});

app.get('/api/scrape/status/:id', (req, res) => {
  const task = getWorkspaceCrawlTasks().get(req.params.id);
  if (!task) return res.status(404).json({ success: false, error: 'Crawl task not found or server restarted.' });
  res.json({ success: true, task_id: task.task_id, status: task.status,
    result: task.status === 'completed' ? task.result : undefined,
    error: task.error, started_at: task.started_at, finished_at: task.finished_at });
});

// 4. Download Single Video
app.post('/api/download', async (req, res) => {
  const { media_url, title, format_id } = req.body;
  if (!media_url) {
    return res.status(400).json({ success: false, error: 'Media URL is required' });
  }

  const job_id = `dl_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  const cleanTitle = title || 'video';

  const job: JobStatus = {
    job_id,
    title: cleanTitle,
    media_url,
    format_id,
    status: 'queued',
    progress_percent: 0,
    speed_mbps: 0,
    eta_seconds: 0,
    total_bytes: 0,
    started_at: Date.now(),
  };

  getWorkspaceJobs().set(job_id, job);
  persistWorkspaceJob(job);
  addLog('info', `Enqueued single download [${job_id}] for: ${cleanTitle}`);
  const workspaceId = getWorkspaceId();
  void recordOperationalEvent(ROOT_DIR, { category: 'download', summary: 'Single download started', workspaceId, actionId: job_id, phase: 'start', details: { job_id, title: cleanTitle, media_url, format_id: format_id || null } });

  (async () => {
    try {
      job.status = 'downloading';
      persistWorkspaceJob(job);
      const result = await runPythonRunner('download-job', {
        job_id,
        media_url,
        title: cleanTitle,
        format_id,
      }, 0, job_id);

      if (result.status === 'completed') {
        job.status = 'completed';
        job.progress_percent = 100;
        job.output_filename = result.output_filename;
        job.output_path = result.output_file;
        job.total_bytes = result.file_size_bytes || 0;
        job.telegram_uploaded = Boolean(result.telegram_uploaded);
        job.telegram_error = result.telegram_result?.error || undefined;
        job.finished_at = Date.now();
        addLog('info', `Job [${job_id}] completed: ${result.output_filename}`);
        if (job.telegram_uploaded) addLog('info', `Telegram video backup completed for: ${cleanTitle}`);
        else addLog('warn', `Telegram video backup failed for ${cleanTitle}: ${job.telegram_error || 'No error details returned'}`);

        // Associate with current link session for 2-link storage management
        const currentSession = getParsedLinkSessions()[getParsedLinkSessions().length - 1];
        if (currentSession && result.output_filename) {
          currentSession.outputFiles.add(result.output_filename);
          currentSession.jobIds.add(job_id);
          currentSession.reportFiles.add(`${job_id}.json`);
        }
      } else {
        job.status = 'failed';
        job.error = result.error || 'Download failed in Python engine';
        job.finished_at = Date.now();
        addLog('error', `Job [${job_id}] failed: ${job.error}`);
      }
      persistWorkspaceJob(job);
      void recordOperationalEvent(ROOT_DIR, { category: 'download', summary: 'Single download ended', workspaceId, actionId: job_id, phase: 'end', details: { job_id, title: cleanTitle, status: job.status, error: job.error || null, output_filename: job.output_filename || null, duration_ms: job.finished_at ? job.finished_at - job.started_at : null } });
    } catch (err: any) {
      job.status = 'failed';
      job.error = err.message;
      job.finished_at = Date.now();
      persistWorkspaceJob(job);
      addLog('error', `Job [${job_id}] unexpected error: ${err.message}`);
      void recordOperationalEvent(ROOT_DIR, { category: 'download', summary: 'Single download failed unexpectedly', workspaceId, actionId: job_id, phase: 'end', details: { job_id, title: cleanTitle, status: 'failed', error: err.message } });
    }
  })();

  res.json({ success: true, job_id, job });
});

// Private service bridge used by NOCTURNE. It only accepts Aethoflix page URLs;
// the existing Scrapling inspector and downloader do the actual preparation.
app.post('/api/nocturne/preparations', (req, res) => {
  if (!isNocturneBridgeAuthorized(req)) return res.status(401).json({ success: false, error: 'Unauthorized bridge request.' });
  let pageUrl: URL;
  try { pageUrl = new URL(String(req.body?.url || '')); } catch { return res.status(400).json({ success: false, error: 'A valid Aethoflix page URL is required.' }); }
  if (pageUrl.protocol !== 'https:' || !['aethoflix.live', 'www.aethoflix.live'].includes(pageUrl.hostname)) {
    return res.status(400).json({ success: false, error: 'Only HTTPS Aethoflix page URLs are accepted.' });
  }
  if (!process.env.SCRAPLING_PUBLIC_URL) return res.status(503).json({ success: false, error: 'SCRAPLING_PUBLIC_URL is not configured.' });
  const id = `nocturne_${randomUUID()}`;
  const job: NocturnePreparation = { id, workspaceId: randomUUID(), sourceUrl: pageUrl.toString(), title: 'Preparing video', status: 'preparing', createdAt: Date.now() };
  nocturnePreparations.set(id, job);
  persistNocturnePreparation(job);
  res.status(202).json({ success: true, id, status: job.status });
  void workspaceContext.run(job.workspaceId, async () => {
    try {
      const inspected = await runPythonRunner('test-website', { url: job.sourceUrl, max_subpages: 0, subpage_offset: 0 }, 180000, id);
      const report = inspected?.inspection;
      const candidates = Array.isArray(report?.videos) ? report.videos : [];
      const video = candidates.find((item: any) => typeof item?.media_url === 'string' && /^https?:\/\//i.test(item.media_url));
      if (!video) throw new Error('Scrapling did not detect a downloadable video stream on that page.');
      job.title = String(video.title || report?.page_title || 'Aethoflix video').trim().slice(0, 120) || 'Aethoflix video';
      job.status = 'downloading';
      persistNocturnePreparation(job);
      const downloadId = `nv_${randomUUID().replace(/-/g, '')}`;
      const downloaded = await runPythonRunner('download-job', { job_id: downloadId, media_url: video.media_url, title: job.title, format_id: 'best' }, 0, downloadId, { disableTelegram: true });
      if (downloaded?.status !== 'completed' || typeof downloaded.output_filename !== 'string') {
        throw new Error(downloaded?.error || 'Scrapling could not prepare a playable video file.');
      }
      job.fileName = path.basename(downloaded.output_filename);
      job.durationSeconds = Number(video.duration) > 0 ? Number(video.duration) : 0;
      job.status = 'ready';
      persistNocturnePreparation(job);
    } catch (error: any) {
      job.status = 'failed';
      job.error = String(error?.message || 'Video preparation failed.').slice(0, 500);
      persistNocturnePreparation(job);
    }
  });
});

app.get('/api/nocturne/preparations/:id', (req, res) => {
  if (!isNocturneBridgeAuthorized(req)) return res.status(401).json({ success: false, error: 'Unauthorized bridge request.' });
  const job = nocturnePreparations.get(req.params.id);
  if (!job) return res.status(404).json({ success: false, error: 'Preparation job was not found.' });
  const result: Record<string, any> = { success: true, id: job.id, status: job.status, title: job.title, durationSeconds: job.durationSeconds, error: job.error };
  if (job.status === 'ready' && job.fileName) {
    const expires = Date.now() + 30 * 24 * 60 * 60 * 1000;
    const signature = nocturneStreamSignature(job.id, expires);
    const base = (process.env.SCRAPLING_PUBLIC_URL || '').replace(/\/$/, '');
    result.videoUrl = `${base}/api/nocturne/streams/${encodeURIComponent(job.id)}?expires=${expires}&signature=${signature}`;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json(result);
});

app.options('/api/nocturne/streams/:id', (req, res) => {
  const allowedOrigin = process.env.NOCTURNE_ORIGIN || '';
  if (allowedOrigin && req.get('origin') === allowedOrigin) res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range');
  res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range');
  res.setHeader('Vary', 'Origin');
  res.status(204).end();
});

app.get('/api/nocturne/streams/:id', (req, res) => {
  const job = nocturnePreparations.get(req.params.id);
  const expires = Number(req.query.expires);
  const supplied = String(req.query.signature || '');
  const expected = Number.isSafeInteger(expires) ? nocturneStreamSignature(req.params.id, expires) : '';
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  if (!job?.fileName || job.status !== 'ready' || expires < Date.now() || expires > Date.now() + 30 * 24 * 60 * 60 * 1000 ||
      expectedBytes.length !== suppliedBytes.length || !timingSafeEqual(expectedBytes, suppliedBytes)) return res.status(404).end();
  const allowedOrigin = process.env.NOCTURNE_ORIGIN || '';
  if (allowedOrigin && req.get('origin') === allowedOrigin) res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range');
  res.setHeader('Vary', 'Origin');
  const filePath = path.join(workspaceStoragePaths(job.workspaceId).downloads, path.basename(job.fileName));
  let stat: fs.Stats;
  try { stat = fs.statSync(filePath); } catch { return res.status(404).end(); }
  const extension = path.extname(job.fileName).toLowerCase();
  const contentType = extension === '.webm' ? 'video/webm' : extension === '.mov' ? 'video/quicktime' : 'video/mp4';
  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) { res.setHeader('Content-Range', `bytes */${stat.size}`); return res.status(416).end(); }
    const start = match[1] ? Number(match[1]) : Math.max(0, stat.size - Number(match[2]));
    const end = match[2] && match[1] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) { res.setHeader('Content-Range', `bytes */${stat.size}`); return res.status(416).end(); }
    res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(filePath, { start, end }).pipe(res);
  }
  res.setHeader('Content-Length', String(stat.size));
  if (req.method === 'HEAD') return res.end();
  return fs.createReadStream(filePath).pipe(res);
});

// One-time, explicitly authorized copy of the pre-workspace shared queue.
// The legacy source is intentionally retained as a backup; it is never auto-claimed.
app.post('/api/nonstop-queue/legacy-migration/claim', async (req, res) => {
  const configuredToken = (process.env.WORKSPACE_MIGRATION_TOKEN || '').trim();
  const suppliedToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  if (!configuredToken) {
    return res.status(503).json({ success: false, error: 'Legacy queue migration is disabled. Configure WORKSPACE_MIGRATION_TOKEN first.' });
  }
  const expected = Buffer.from(configuredToken);
  const supplied = Buffer.from(suppliedToken);
  if (!suppliedToken || expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
    return res.status(403).json({ success: false, error: 'Invalid migration token.' });
  }

  const workspaceId = getWorkspaceId();
  const runtime = getQueueRuntime(workspaceId);
  // A normal page load checks restore-status first, which marks an empty
  // workspace as restoreCompleted. That alone is not queue activity and must
  // not prevent the owner from claiming the retained legacy queue.
  if (runtime.restoreStatus === 'restoring' || runtime.workerActive || runtime.state.is_running ||
      runtime.state.total_items > 0 || runtime.state.pending_items.length > 0 || runtime.currentItem) {
    return res.status(409).json({ success: false, error: 'This browser workspace already has queue activity. Migration was not started.' });
  }

  const targetRowId = queueWorkspaceRowId(workspaceId);
  const targetCheckpoint = queueCheckpointPath(workspaceId);
  const legacyCheckpoint = path.join(LOGS_DIR, 'nonstop-queue.json');
  if (fs.existsSync(targetCheckpoint)) {
    return res.status(409).json({ success: false, error: 'A workspace queue checkpoint already exists. Migration will not overwrite it.' });
  }

  const config = getSupabaseQueueConfig();
  let legacyState: any = null;
  let source: 'supabase' | 'local' | null = null;
  if (config) {
    const existingTarget = await fetch(`${config.url}/rest/v1/vortex_queue_state?id=eq.${encodeURIComponent(targetRowId)}&select=id`, {
      headers: { apikey: config.key, Authorization: `Bearer ${config.key}` },
    });
    if (!existingTarget.ok) return res.status(502).json({ success: false, error: `Could not check destination queue: HTTP ${existingTarget.status}` });
    const targetRows = await existingTarget.json() as any[];
    if (Array.isArray(targetRows) && targetRows.length) {
      return res.status(409).json({ success: false, error: 'A Supabase workspace queue already exists. Migration will not overwrite it.' });
    }

    const legacyResponse = await fetch(`${config.url}/rest/v1/vortex_queue_state?id=eq.main&select=state`, {
      headers: { apikey: config.key, Authorization: `Bearer ${config.key}` },
    });
    if (!legacyResponse.ok) return res.status(502).json({ success: false, error: `Could not read legacy Supabase queue: HTTP ${legacyResponse.status}` });
    const legacyRows = await legacyResponse.json() as Array<{ state?: any }>;
    if (Array.isArray(legacyRows) && legacyRows[0]?.state) {
      legacyState = legacyRows[0].state;
      source = 'supabase';
    }
  }

  if (!legacyState && fs.existsSync(legacyCheckpoint)) {
    try {
      legacyState = JSON.parse(fs.readFileSync(legacyCheckpoint, 'utf-8'));
      source = 'local';
    } catch {
      return res.status(422).json({ success: false, error: 'The legacy local queue checkpoint is unreadable. No data was changed.' });
    }
  }
  if (!legacyState || !Array.isArray(legacyState.pending_items)) {
    return res.status(404).json({ success: false, error: 'No readable legacy queue was found. No data was changed.' });
  }

  const safeState = {
    is_running: legacyState.pending_items.length > 0 || Boolean(legacyState.current_item),
    total_items: Number(legacyState.total_items) || legacyState.pending_items.length,
    current_index: Number(legacyState.current_index) || 0,
    completed_count: Number(legacyState.completed_count) || 0,
    failed_count: Number(legacyState.failed_count) || 0,
    pending_items: legacyState.pending_items.filter((item: any) => item && typeof item.media_url === 'string' && item.media_url.trim()),
    current_item: legacyState.current_item && typeof legacyState.current_item.media_url === 'string' ? legacyState.current_item : null,
    saved_at: Date.now(),
  };

  if (config) {
    const writeResponse = await fetch(`${config.url}/rest/v1/vortex_queue_state?id=eq.${encodeURIComponent(targetRowId)}`, {
      method: 'POST',
      headers: {
        apikey: config.key,
        Authorization: `Bearer ${config.key}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=ignore-duplicates,return=minimal',
      },
      body: JSON.stringify({ id: targetRowId, state: safeState, updated_at: new Date().toISOString() }),
    });
    if (!writeResponse.ok) return res.status(502).json({ success: false, error: `Could not copy legacy queue to Supabase: HTTP ${writeResponse.status}` });

    const verifyResponse = await fetch(`${config.url}/rest/v1/vortex_queue_state?id=eq.${encodeURIComponent(targetRowId)}&select=state`, {
      headers: { apikey: config.key, Authorization: `Bearer ${config.key}` },
    });
    if (!verifyResponse.ok) return res.status(502).json({ success: false, error: 'Could not verify the copied Supabase queue. The legacy source was retained.' });
    const verifyRows = await verifyResponse.json() as Array<{ state?: any }>;
    if (!verifyRows[0]?.state || !Array.isArray(verifyRows[0].state.pending_items)) {
      return res.status(502).json({ success: false, error: 'Supabase did not confirm the copied queue. The legacy source was retained.' });
    }
    Object.assign(safeState, verifyRows[0].state);
  }

  try {
    fs.mkdirSync(path.dirname(targetCheckpoint), { recursive: true });
    const tempPath = `${targetCheckpoint}.migration.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(safeState), { encoding: 'utf-8', flag: 'wx' });
    fs.renameSync(tempPath, targetCheckpoint);
  } catch (error: any) {
    return res.status(500).json({ success: false, error: `Could not write workspace checkpoint: ${error.message}. Legacy source was retained.` });
  }

  runtime.state.pending_items = [
    ...(safeState.current_item ? [safeState.current_item] : []),
    ...safeState.pending_items,
  ];
  runtime.state.total_items = safeState.total_items;
  runtime.state.current_index = safeState.current_index;
  runtime.state.completed_count = safeState.completed_count;
  runtime.state.failed_count = safeState.failed_count;
  runtime.state.is_running = runtime.state.pending_items.length > 0;
  runtime.restoreStatus = 'success';
  runtime.restoreCompleted = true;
  runtime.restoreMessage = `Legacy queue copied from ${source}. ${runtime.state.pending_items.length} unfinished download(s) recovered.`;
  runtime.restoreNoticeUntil = Date.now() + 45_000;
  if (config) await persistNonstopQueueState(workspaceId);
  if (runtime.state.pending_items.length) void processNextNonstopItem(workspaceId);

  return res.json({
    success: true,
    source,
    recovered_items: runtime.state.pending_items.length,
    legacy_source_retained: true,
    message: 'Legacy queue copied into this browser workspace. The old shared source was not deleted.',
  });
});

// Queue restore controls are scoped to the signed browser workspace.
app.get('/api/nonstop-queue/restore-status', async (_req, res) => {
  const workspaceId = getWorkspaceId();
  await ensureQueueRestored(workspaceId);
  const runtime = getQueueRuntime(workspaceId);
  if (runtime.restoreNoticeUntil && Date.now() > runtime.restoreNoticeUntil) {
    runtime.restoreStatus = 'idle';
    runtime.restoreMessage = '';
    runtime.restoreNoticeUntil = 0;
  }
  const browserId = 'BRW-' + workspaceId.replace(/-/g, '').slice(0, 10).toUpperCase();
  res.json({ success: true, restore: { status: runtime.restoreStatus, message: `${runtime.restoreMessage} Browser ID: ${browserId}.`, browser_id: browserId, workspace_id: workspaceId } });
});

app.post('/api/nonstop-queue/restore-cancel', (_req, res) => {
  const runtime = getQueueRuntime();
  if (runtime.restoreStatus !== 'restoring') {
    return res.json({ success: false, restore: { status: runtime.restoreStatus, message: runtime.restoreMessage } });
  }
  runtime.restoreStatus = 'cancelled';
  runtime.restoreMessage = 'Queue restoration cancelled.';
  runtime.restoreController?.abort();
  runtime.restoreNoticeUntil = Date.now() + 45_000;
  addLog('warn', runtime.restoreMessage);
  void recordOperationalEvent(ROOT_DIR, { category: 'queue-restore', summary: 'Browser user cancelled queue restoration', workspaceId: getWorkspaceId(), details: { restore_status: runtime.restoreStatus, message: runtime.restoreMessage } });
  res.json({ success: true, restore: { status: runtime.restoreStatus, message: runtime.restoreMessage } });
});

// 4b. Download All Nonstop Queue
app.post('/api/download-all-nonstop', async (req, res) => {
  const { videos } = req.body;
  if (!Array.isArray(videos) || videos.length === 0) {
    return res.status(400).json({ success: false, error: 'Videos array is required' });
  }
  const workspaceId = getWorkspaceId();
  await ensureQueueRestored(workspaceId);
  const runtime = getQueueRuntime(workspaceId);
  const queue = runtime.state;
  const submittedItems: QueueItem[] = videos.map((v: any) => ({
    media_url: v.media_url,
    title: v.title,
    format_id: v.selected_format_id || v.format_id || 'best',
  })).filter((item: QueueItem) => typeof item.media_url === 'string' && item.media_url.trim());
  if (!submittedItems.length) return res.status(400).json({ success: false, error: 'No valid video URLs were supplied' });
  // Deduplicate across the complete queue run, including in-flight and completed items.
  const newItems: QueueItem[] = [];
  for (const item of submittedItems) {
    const key = queueItemKey(item.media_url);
    if (runtime.queuedUrlKeys.has(key)) continue;
    runtime.queuedUrlKeys.add(key);
    newItems.push(item);
  }
  const duplicatesSkipped = submittedItems.length - newItems.length;
  if (!newItems.length) {
    const backedUp = runtime.lastRemoteSaveAt >= runtime.latestQueueMutationAt && runtime.latestQueueMutationAt > 0;
    return res.status(backedUp ? 200 : 503).json({ success: backedUp, message: `All ${duplicatesSkipped} submitted video(s) are already part of this queue; no duplicates were added.`, duplicates_skipped: duplicatesSkipped, queue: { total: queue.total_items, current: queue.current_index, pending: queue.pending_items.length, is_running: queue.is_running }, ...(backedUp ? {} : { error: 'The existing queue checkpoint is still not confirmed in Supabase.', backup_error: runtime.lastRemoteSaveError }) });
  }

  const wasRunning = queue.is_running;
  if (!wasRunning || !queueRunIds.has(workspaceId)) {
    const queueActionId = 'queue_' + randomUUID();
    queueRunIds.set(workspaceId, queueActionId);
    void recordOperationalEvent(ROOT_DIR, { category: 'queue', summary: 'Browser started a nonstop download queue', workspaceId, actionId: queueActionId, phase: 'start', details: { newly_added_items: newItems.length, existing_pending_items: queue.pending_items.length, completed_count: queue.completed_count, failed_count: queue.failed_count } });
  }
  queue.pending_items.push(...newItems);
  queue.total_items += newItems.length;
  queue.is_running = true;
  await persistNonstopQueueState(workspaceId);
  if (runtime.lastRemoteSaveAt < runtime.latestQueueMutationAt) {
    return res.status(503).json({
      success: false,
      error: 'The queue is safely held in this running instance and will retry its Supabase backup every 20 seconds. Downloads will begin automatically only after Supabase confirms the checkpoint. If this is PostgreSQL error 23514, run the latest supabase-queue-schema.sql in the Supabase SQL Editor.',
      backup_error: runtime.lastRemoteSaveError || 'Supabase checkpoint verification is pending.',
      queue: { total: queue.total_items, current: queue.current_index, pending: queue.pending_items.length, is_running: queue.is_running },
    });
  }
  addLog('info', `Enqueued ${newItems.length} new video(s) into this browser's private queue; skipped ${duplicatesSkipped} duplicate(s) (Total items: ${queue.total_items})`);
  if (!runtime.currentItem) void processNextNonstopItem(workspaceId);

  res.json({
    success: true,
    message: `Added ${newItems.length} new video(s) to your private queue; skipped ${duplicatesSkipped} duplicate(s)`,
    duplicates_skipped: duplicatesSkipped,
    queue: { total: queue.total_items, current: queue.current_index, pending: queue.pending_items.length, is_running: queue.is_running },
  });
});

app.get('/api/nonstop-queue/status', async (_req, res) => {
  const workspaceId = getWorkspaceId();
  await ensureQueueRestored(workspaceId);
  const runtime = getQueueRuntime(workspaceId);
  const queue = runtime.state;
  res.json({
    success: true,
    queue: {
      is_running: queue.is_running,
      total_items: queue.total_items,
      current_index: queue.current_index,
      current_title: queue.current_title,
      completed_count: queue.completed_count,
      failed_count: queue.failed_count,
      pending_count: queue.pending_items.length,
      durable_backup: {
        configured: Boolean(getSupabaseQueueConfig()),
        retrying: Boolean(runtime.backupRetryTimer),
        confirmed: runtime.lastRemoteSaveAt >= runtime.latestQueueMutationAt && runtime.latestQueueMutationAt > 0,
        last_error: runtime.lastRemoteSaveError,
      },
    },
  });
});

app.post('/api/nonstop-queue/stop', async (_req, res) => {
  const workspaceId = getWorkspaceId();
  const runtime = getQueueRuntime(workspaceId);
  const queue = runtime.state;
  const pendingItemsDiscarded = queue.pending_items.length;
  const queuePendingBeforeStop = queue.pending_items.length;
  const inFlightTitle = runtime.currentItem?.title || queue.current_title || null;
  const queueActionId = queueRunIds.get(workspaceId);
  queue.is_running = false;
  queue.pending_items = [];
  runtime.queuedUrlKeys.clear();
  runtime.dispatchScheduled = false;
  runtime.currentItem = null;
  queue.current_title = '';
  await persistNonstopQueueState(workspaceId);

  addLog('warn', 'Halt request received for this browser workspace; terminating its active download processes.');
  void recordOperationalEvent(ROOT_DIR, { category: 'queue', summary: 'Browser user requested queue termination', workspaceId, actionId: queueActionId, phase: queueActionId ? 'end' : undefined, details: { pending_items_discarded: pendingItemsDiscarded, in_flight_item: inFlightTitle, active_processes: Array.from(activeProcesses.values()).filter(entry => entry.workspaceId === workspaceId).length, completed_count: queue.completed_count, failed_count: queue.failed_count, outcome: 'terminated_by_user' } });
  if (queueActionId) queueRunIds.delete(workspaceId);
  for (const [runId, entry] of activeProcesses.entries()) {
    if (entry.workspaceId !== workspaceId) continue;
    addLog('warn', `Forcefully killing this workspace's active process [${entry.action}] (PID: ${entry.proc?.pid})`);
    terminateProcessEntry(entry);
    activeProcesses.delete(runId);
  }

  for (const job of getWorkspaceJobs().values()) {
    if (job.status === 'downloading' || job.status === 'processing_ffmpeg' || job.status === 'queued' || job.status === 'starting') {
      job.status = 'failed';
      job.error = 'Operation halted and terminated by user';
      job.finished_at = Date.now();
      persistWorkspaceJob(job, workspaceId);
    }
  }
  res.json({ success: true, message: 'Your private nonstop queue and its tracked processes were stopped.' });
});

// Cancel a specific job
app.post('/api/jobs/cancel/:id', (req, res) => {
  const jobId = req.params.id;
  const job = getWorkspaceJobs().get(jobId);

  for (const [runId, entry] of activeProcesses.entries()) {
    if (entry.jobId === jobId && entry.workspaceId === getWorkspaceId()) {
      terminateProcessEntry(entry);
      activeProcesses.delete(runId);
    }
  }

  if (job) {
    job.status = 'failed';
    job.error = 'Canceled by user';
    job.finished_at = Date.now();
    persistWorkspaceJob(job);
    addLog('warn', `Job [${jobId}] canceled by user`);
    void recordOperationalEvent(ROOT_DIR, { category: 'download', summary: 'User canceled a download job', workspaceId: getWorkspaceId(), actionId: jobId, phase: 'end', details: { job_id: jobId, title: job.title, status: 'canceled_by_user' } });
    return res.json({ success: true, message: `Job ${jobId} canceled` });
  }

  res.status(404).json({ success: false, error: 'Job not found' });
});

// Delete a single job from the queue tracker
app.delete('/api/jobs/:id', (req, res) => {
  const jobId = req.params.id;
  if (getWorkspaceJobs().has(jobId)) {
    getWorkspaceJobs().delete(jobId);
    // Also remove from disk log if present
    const jobFile = path.join(workspaceStoragePaths().logs, 'jobs', `${jobId}.json`);
    if (fs.existsSync(jobFile)) {
      try {
        fs.unlinkSync(jobFile);
      } catch {}
    }
    return res.json({ success: true, message: `Job ${jobId} deleted from queue` });
  }
  res.status(404).json({ success: false, error: 'Job not found' });
});

// Clear all finished/failed jobs
app.delete('/api/jobs', (req, res) => {
  let cleared = 0;
  for (const [id, job] of getWorkspaceJobs().entries()) {
    if (job.status === 'completed' || job.status === 'failed') {
      getWorkspaceJobs().delete(id);
      cleared++;
      const jobFile = path.join(workspaceStoragePaths().logs, 'jobs', `${id}.json`);
      if (fs.existsSync(jobFile)) {
        try {
          fs.unlinkSync(jobFile);
        } catch {}
      }
    }
  }
  addLog('info', `Cleared ${cleared} finished/failed jobs from queue`);
  void recordOperationalEvent(ROOT_DIR, { category: 'queue', summary: 'Browser cleared finished/failed job history', workspaceId: getWorkspaceId(), details: { jobs_cleared: cleared } });
  res.json({ success: true, cleared });
});

// 5. Jobs Status
app.get('/api/jobs', (req, res) => {
  const workspaceId = getWorkspaceId();
  restoreWorkspaceJobs(workspaceId);
  const jobsList = Array.from(getWorkspaceJobs().values())
    .sort((a, b) => b.started_at - a.started_at)
    .map(({ output_path: _privateOutputPath, ...job }) => job);
  res.json({ success: true, jobs: jobsList });
});

// 6. Downloaded Files List & Stream
app.get('/api/downloads', (req, res) => {
  try {
    const files = fs.readdirSync(workspaceStoragePaths().downloads);
    const videoFiles = files
      .filter((f) => !/(?:\.tmp(?:\.|$)|\.part(?:-|\.|$)|\.ytdl$)/i.test(f))
      .filter((f) => f.endsWith('.mp4') || f.endsWith('.mkv') || f.endsWith('.webm'))
      .map((fileName) => {
        const fullPath = path.join(workspaceStoragePaths().downloads, fileName);
        const stats = fs.statSync(fullPath);
        if (!stats.isFile()) return null;
        return {
          filename: fileName,
          size_bytes: stats.size,
          size_mb: (stats.size / (1024 * 1024)).toFixed(2),
          created_at: stats.birthtime,
          modified_at: stats.mtime,
        };
      })
      .filter((file): file is NonNullable<typeof file> => file !== null)
      .sort((a, b) => b.modified_at.getTime() - a.modified_at.getTime());

    res.json({ success: true, files: videoFiles });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Stream MP4 video with HTTP 206 Partial Content support for in-browser playback
app.get('/api/downloads/stream/:filename', (req, res) => {
  const fileName = path.basename(req.params.filename);
  const filePath = path.join(workspaceStoragePaths().downloads, fileName);

  if (!fs.existsSync(filePath)) {
    return res.status(404).send('File not found');
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  if (range) {
    const match = /^bytes=(\\d*)-(\\d*)$/.exec(range.trim());
    if (!match || (!match[1] && !match[2])) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }

    let start: number;
    let end: number;
    if (!match[1]) {
      const suffixLength = Number(match[2]);
      if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }
      start = Math.max(0, fileSize - suffixLength);
      end = fileSize - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Number(match[2]) : fileSize - 1;
    }

    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= fileSize || end < start) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    end = Math.min(end, fileSize - 1);
    const chunksize = end - start + 1;
    const file = fs.createReadStream(filePath, { start, end });
    const head = {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': 'video/mp4',
    };

    res.writeHead(206, head);
    file.pipe(res);
  } else {
    const head = {
      'Content-Length': fileSize,
      'Content-Type': 'video/mp4',
    };
    res.writeHead(200, head);
    fs.createReadStream(filePath).pipe(res);
  }
});

// Direct file download attachment
app.get('/api/downloads/file/:filename', (req, res) => {
  const fileName = path.basename(req.params.filename);
  const filePath = path.join(workspaceStoragePaths().downloads, fileName);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found' });
  }

  res.download(filePath, fileName);
});

// Delete downloaded file and its report
app.delete('/api/downloads/:filename', (req, res) => {
  try {
    const rawParam = req.params.filename;
    const fileName = path.basename(decodeURIComponent(rawParam));
    const filePath = path.join(workspaceStoragePaths().downloads, fileName);

    let deletedFile = false;
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      deletedFile = true;
      addLog('info', `Deleted downloaded video file: ${fileName}`);
      void recordOperationalEvent(ROOT_DIR, { category: 'storage', summary: 'Browser deleted a downloaded media file', workspaceId: getWorkspaceId(), details: { filename: fileName } });
    }

    // Also remove associated report in reports/
    try {
      const reports = fs.readdirSync(workspaceStoragePaths().reports);
      for (const rep of reports) {
        if (!rep.endsWith('.json')) continue;
        const repPath = path.join(workspaceStoragePaths().reports, rep);
        try {
          const content = JSON.parse(fs.readFileSync(repPath, 'utf-8'));
          if (content.output_filename === fileName || content.output_file?.includes(fileName)) {
            fs.unlinkSync(repPath);
            addLog('info', `Removed matching JSON report: ${rep}`);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

    if (deletedFile) {
      res.json({ success: true, message: `File ${fileName} removed` });
    } else {
      res.status(404).json({ success: false, error: 'File not found on disk' });
    }
  } catch (err: any) {
    addLog('error', `Failed to delete file: ${err.message}`);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 6b. Storage Management & 2-Link Retention Status
app.get('/api/storage/status', (req, res) => {
  try {
    const retainedSessions = getParsedLinkSessions().slice(-2);
    const files = fs.readdirSync(workspaceStoragePaths().downloads).filter((f) => !f.startsWith('.'));
    const reports = fs.readdirSync(workspaceStoragePaths().reports).filter((f) => f.endsWith('.json'));
    
    let totalBytes = 0;
    for (const f of files) {
      try {
        totalBytes += fs.statSync(path.join(workspaceStoragePaths().downloads, f)).size;
      } catch {}
    }

    res.json({
      success: true,
      max_retained_links: 2,
      active_retained_sessions: retainedSessions.map((s) => ({
        url: s.url,
        domain: s.domain,
        parsed_at: s.parsedAt,
        files_count: s.outputFiles.size,
      })),
      total_files: files.length,
      total_reports: reports.length,
      total_size_mb: (totalBytes / (1024 * 1024)).toFixed(1),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/storage/purge', (req, res) => {
  try {
    purgeOlderSessionsData(getWorkspaceId());
    res.json({ success: true, message: 'Purged older remaining data outside the 2 most recent links.' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 7. JSON Reports
app.get('/api/reports', (req, res) => {
  try {
    const files = fs.readdirSync(workspaceStoragePaths().reports).filter((f) => f.endsWith('.json'));
    const reports = files
      .map((f) => {
        try {
          const content = JSON.parse(fs.readFileSync(path.join(workspaceStoragePaths().reports, f), 'utf-8'));
          const safeContent = { ...content };
          // Reports are workspace-private, but must not disclose server filesystem paths.
          for (const key of ['output_path', 'file_path']) delete safeContent[key];
          if (typeof safeContent.output_file === 'string') {
            safeContent.output_file = path.basename(safeContent.output_file);
          }
          return {
            report_id: f.replace('.json', ''),
            file_name: f,
            ...safeContent,
          };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a: any, b: any) => (b.start_time || 0) - (a.start_time || 0));

    res.json({ success: true, reports });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8. Telegram Bot API Integration
app.post('/api/telegram/test', async (req, res) => {
  const { telegram_bot_token, telegram_chat_id, telegram_api_id, telegram_api_hash } = req.body;
  const actionId = 'telegram_test_' + randomUUID(); const workspaceId = getWorkspaceId();
  void recordOperationalEvent(ROOT_DIR, { category: 'telegram-test', summary: 'Telegram connection test started', workspaceId, actionId, phase: 'start', details: { custom_bot_supplied: Boolean(telegram_bot_token), custom_channel_supplied: Boolean(telegram_chat_id) } });
  try {
    const result = await runPythonRunner('telegram-test', {
      telegram_bot_token,
      telegram_chat_id,
      telegram_api_id,
      telegram_api_hash,
    }, 0, actionId);
    void recordOperationalEvent(ROOT_DIR, { category: 'telegram-test', summary: 'Telegram connection test ended', workspaceId, actionId, phase: 'end', details: { success: Boolean(result?.success), bot_username: result?.bot_username || null, channel_id: result?.chat_id || telegram_chat_id || null, error: result?.error || null } });
    res.json(result);
  } catch (err: any) {
    void recordOperationalEvent(ROOT_DIR, { category: 'telegram-test', summary: 'Telegram connection test failed', workspaceId, actionId, phase: 'end', details: { error: err.message } });
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/telegram/upload', async (req, res) => {
  const { filename, title } = req.body;
  if (!filename) {
    return res.status(400).json({ success: false, error: 'Filename is required' });
  }
  const cleanName = path.basename(String(filename));
  if (/(?:\.tmp(?:\.|$)|\.part(?:-|\.|$)|\.ytdl$)/i.test(cleanName)) {
    return res.status(400).json({ success: false, error: 'This is an incomplete temporary download and cannot be uploaded.' });
  }
  const filePath = path.join(workspaceStoragePaths().downloads, cleanName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ success: false, error: `File not found: ${cleanName}` });
  }

  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    return res.status(400).json({ success: false, error: 'The requested path is not a file.' });
  }
  const sizeMb = (stat.size / 1024 / 1024).toFixed(1);

  // Load configured settings
  let settings: any = {};
  const settingsFile = workspaceSettingsFile();
  if (fs.existsSync(settingsFile)) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    } catch {}
  }

  const actionId = 'telegram_upload_' + randomUUID(); const workspaceId = getWorkspaceId();
  void recordOperationalEvent(ROOT_DIR, { category: 'telegram-upload', summary: 'Manual Telegram media upload started', workspaceId, actionId, phase: 'start', details: { filename: cleanName, size_mb: sizeMb, destination_configured: Boolean(settings.telegram_chat_id || process.env.TELEGRAM_BACKUP_CHAT_ID || process.env.TELEGRAM_CHAT_ID) } });
  try {
    addLog('info', `Dispatching high-capacity video upload to Telegram: ${cleanName} (${sizeMb} MB)`);
    const result = await runPythonRunner('telegram-upload', {
      title: title || cleanName,
      file_path: filePath,
      file_size_bytes: stat.size,
      telegram_bot_token: req.body.telegram_bot_token || settings.telegram_bot_token,
      telegram_chat_id: req.body.telegram_chat_id || settings.telegram_chat_id,
      telegram_api_id: req.body.telegram_api_id || settings.telegram_api_id,
      telegram_api_hash: req.body.telegram_api_hash || settings.telegram_api_hash,
    }, 0, actionId);
    void recordOperationalEvent(ROOT_DIR, { category: 'telegram-upload', summary: 'Manual Telegram media upload ended', workspaceId, actionId, phase: 'end', details: { success: Boolean(result?.success), method: result?.method || null, error: result?.error || null } });
    res.json(result);
  } catch (err: any) {
    addLog('error', `Telegram upload failed: ${err.message}`);
    void recordOperationalEvent(ROOT_DIR, { category: 'telegram-upload', summary: 'Manual Telegram media upload failed', workspaceId, actionId, phase: 'end', details: { error: err.message } });
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9. Logs
app.get('/api/logs', (req, res) => {
  const workspaceId = (req as any).workspaceId as string;
  res.json({ success: true, logs: workspaceLogs.get(workspaceId) || [] });
});

// -------------------------------------------------------------
// Vite Middleware / Static Serving
// -------------------------------------------------------------
initializeOwnerMonitoring(app, {
  rootDir: ROOT_DIR,
  getWorkspaceIds: () => {
    const dir = path.join(ROOT_DIR, 'data', 'workspaces');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((id) => /^[0-9a-f-]{36}$/i.test(id) && fs.statSync(path.join(dir, id)).isDirectory()) : [];
  },
  resumeCrawl: (workspaceId, taskId) => resumeCrawlForWorkspace(workspaceId, taskId),
  stopWorkspace: (workspaceId) => {
    const entries = Array.from(activeProcesses.values()).filter((entry) => entry.workspaceId === workspaceId);
    entries.forEach((entry) => terminateProcessEntry(entry));
    const runtime = queueRuntimes.get(workspaceId);
    const pendingQueueItems = runtime?.state.pending_items.length || 0;
    if (runtime) {
      runtime.state.is_running = false; runtime.state.pending_items = []; runtime.dispatchScheduled = false; runtime.currentItem = null; runtime.state.current_title = '';
      runtime.restoreController?.abort(); void persistNonstopQueueState(workspaceId);
      for (const job of (workspaceJobs.get(workspaceId)?.values() || [])) {
        if (!['completed', 'failed'].includes(job.status)) { job.status = 'failed'; job.error = 'Stopped by owner from Control Center'; job.finished_at = Date.now(); persistWorkspaceJob(job, workspaceId); }
      }
    }
    void recordOperationalEvent(ROOT_DIR, { category: 'owner-control', summary: 'Owner stopped browser workspace tasks', workspaceId, details: { active_processes_stopped: entries.length, pending_queue_items_discarded: pendingQueueItems } });
    return { stopped: entries.length, details: entries.map((entry) => entry.action + ':' + entry.id) };
  },
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(ROOT_DIR, 'dist')));
    app.get('*', (req, res) => {
      res.sendFile(path.join(ROOT_DIR, 'dist', 'index.html'));
    });
  }

  httpServer = app.listen(PORT, '0.0.0.0', () => {
    addLog('info', `Vortex Video Scraper & Downloader online on http://0.0.0.0:${PORT}`);
    void recordOperationalEvent(ROOT_DIR, { category: 'server', summary: 'Koyeb instance started; Vortex web server is online', details: { port: PORT, node_version: process.version, workspace_secret_configured: Boolean(process.env.WORKSPACE_SECRET), supabase_configured: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) } });
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

async function shutdownGracefully(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  addLog('warn', `Received ${signal}; beginning graceful shutdown.`);
  for (const [workspaceId, actionId] of queueRunIds.entries()) {
    const runtime = queueRuntimes.get(workspaceId);
    void recordOperationalEvent(ROOT_DIR, { category: 'queue', summary: 'Queue interrupted by server shutdown/restart', workspaceId, actionId, phase: 'end', details: { signal, pending_items: runtime?.state.pending_items.length || 0, completed_count: runtime?.state.completed_count || 0, failed_count: runtime?.state.failed_count || 0, outcome: 'interrupted_by_server_restart' } });
  }
  void recordOperationalEvent(ROOT_DIR, { category: 'server', summary: 'Server shutdown/restart signal received', details: { signal, active_processes: activeProcesses.size, workspaces_with_loaded_queues: queueRuntimes.size } });

  // Stop dispatching new items for every workspace while allowing active runners
  // to drain during the platform's termination grace period.
  for (const runtime of queueRuntimes.values()) runtime.state.is_running = false;
  if (httpServer) {
    httpServer.close();
    try { httpServer.closeIdleConnections?.(); } catch {}
  }

  const deadline = Date.now() + SHUTDOWN_GRACE_MS;
  while (activeProcesses.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  // Requeue every in-flight workspace item and persist each isolated snapshot.
  for (const [workspaceId, runtime] of queueRuntimes.entries()) {
    if (runtime.currentItem) {
      runtime.state.pending_items.unshift(runtime.currentItem);
      runtime.currentItem = null;
    }
    await persistNonstopQueueState(workspaceId, true);
  }

  const restoredQueueSummary = Array.from(queueRuntimes.entries()).map(([id, runtime]) => ({ browser_id: 'BRW-' + id.replace(/-/g, '').slice(0, 10).toUpperCase(), pending: runtime.state.pending_items.length, completed: runtime.state.completed_count, failed: runtime.state.failed_count, running: runtime.state.is_running }));
  void recordOperationalEvent(ROOT_DIR, { category: 'server', summary: 'Graceful shutdown queue checkpoints saved', details: { queue_workspaces: JSON.stringify(restoredQueueSummary), active_processes_remaining: activeProcesses.size } });
  if (activeProcesses.size > 0) {
    for (const entry of activeProcesses.values()) {
      try { entry.proc?.kill('SIGTERM'); } catch {}
    }
    addLog('warn', `Grace period expired with ${activeProcesses.size} engine process(es) active; saved resumable queue state and sent SIGTERM.`);
  } else {
    addLog('info', 'Active engine processes drained; resumable nonstop queue checkpoint saved.');
  }

  setTimeout(() => process.exit(0), 1_000).unref();
}

process.on('SIGTERM', () => { void shutdownGracefully('SIGTERM'); });
process.on('SIGINT', () => { void shutdownGracefully('SIGINT'); });

const startupQueueRestoreSummary: Array<Record<string, unknown>> = [];

// Temporary watch rooms share one workspace-owned, browser-playable media file.
// Room access uses a per-room bearer key that is exchanged for an HttpOnly cookie.
async function restoreAllWorkspaceState() {
  const workspacesDir = path.join(ROOT_DIR, 'data', 'workspaces');
  if (!fs.existsSync(workspacesDir)) return;
  const workspaceIds = fs.readdirSync(workspacesDir).filter((id) =>
    /^[0-9a-f-]{36}$/i.test(id) && fs.statSync(path.join(workspacesDir, id)).isDirectory()
  );
  const supabaseConfigured = Boolean(getSupabaseQueueConfig());
  for (let offset = 0; offset < workspaceIds.length; offset += 4) {
    const batch = workspaceIds.slice(offset, offset + 4);
    await Promise.all(batch.map(async (workspaceId) => workspaceContext.run(workspaceId, async () => {
      try {
        restoreWorkspaceJobs(workspaceId);
        getWorkspaceCrawlTasks(workspaceId);
        const hasLocalCheckpoint = fs.existsSync(queueCheckpointPath(workspaceId));
        if (!supabaseConfigured && !hasLocalCheckpoint) return;
        await ensureQueueRestored(workspaceId);
        const runtime = getQueueRuntime(workspaceId);
        const summary = {
          browser_id: 'BRW-' + workspaceId.replace(/-/g, '').slice(0, 10).toUpperCase(),
          restore_status: runtime.restoreStatus,
          pending_items: runtime.state.pending_items.length,
          completed_count: runtime.state.completed_count,
          failed_count: runtime.state.failed_count,
          queue_running: runtime.state.is_running,
          source: hasLocalCheckpoint ? 'supabase_or_local_checkpoint' : 'supabase',
        };
        startupQueueRestoreSummary.push(summary);
        if (runtime.state.pending_items.length > 0 && runtime.state.is_running) {
          if (!queueRunIds.has(workspaceId)) {
            const actionId = 'queue_recovery_' + randomUUID();
            queueRunIds.set(workspaceId, actionId);
            void recordOperationalEvent(ROOT_DIR, { category: 'queue', summary: 'Queue automatically resumed after server restart', workspaceId, actionId, phase: 'start', details: { pending_items: runtime.state.pending_items.length, completed_count: runtime.state.completed_count, failed_count: runtime.state.failed_count, source: summary.source } });
          }
          void recordOperationalEvent(ROOT_DIR, { category: 'queue-restore', summary: 'Browser queue restored and automatic processing resumed', workspaceId, details: summary });
        }
      } catch (error: any) {
        console.error('[Workspace] Startup recovery failed for', workspaceId, error.message);
        void recordOperationalEvent(ROOT_DIR, { category: 'workspace-recovery', summary: 'Workspace startup recovery failed', workspaceId, details: { error: error.message } });
      }
    })));
  }
}

async function bootstrapServer() {
  // Start accepting traffic promptly; recovery runs immediately after listen.
  await startServer();
  await restoreAllWorkspaceState();
  const resumed = startupQueueRestoreSummary.filter((item) => Number(item.pending_items) > 0 && item.queue_running).length;
  const failed = startupQueueRestoreSummary.filter((item) => item.restore_status !== 'success').length;
  void recordOperationalEvent(ROOT_DIR, {
    category: 'server-recovery',
    summary: 'Startup recovery scan completed for saved browser workspaces',
    details: {
      workspaces_checked: startupQueueRestoreSummary.length,
      queues_resumed: resumed,
      restore_failures: failed,
      browsers: JSON.stringify(startupQueueRestoreSummary.slice(0, 6)),
      additional_browser_summaries_omitted: Math.max(0, startupQueueRestoreSummary.length - 6),
    },
  });
}

bootstrapServer().catch((err) => {
  console.error('Fatal server startup failure:', err);
  process.exit(1);
});
