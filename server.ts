import { researchContext } from './server/seo/workspace.ts';
import { registerWorkspace, workspaceStore } from './server/seo/workspace-routes.ts';
import 'dotenv/config';
import { executeAdaptive } from './server/seo/agent-core.ts';
import { registerWordPress } from './server/seo/wordpress.ts';
import { research, chooseResearchTool } from './server/seo/research.ts';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import { createServer as createViteServer } from 'vite';
import type {
  AuditResult,
  CrawlProgress,
  ImplementationTask,
  ReportType,
  SpecialistRole,
} from './shared/types.ts';
import { computeRegressionDiff } from './server/seo/analyzer.ts';
import { DEFAULT_CRAWL_OPTIONS, runCrawlAudit, runOfflineHtmlAudit } from './server/seo/crawler.ts';
import {
  generatePatchProposal,
  runSeoAssistantChat,
  runSpecialistWorkflow,
  SPECIALIST_META,
} from './server/seo/gemini.ts';
import { fetchPageSpeedInsights, parseLighthouseOrPsiJson } from './server/seo/pagespeed.ts';
import { buildReport, REPORT_CATALOG } from './server/seo/reports.ts';
import { validateCrawlUrlSyntax } from './server/seo/security.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.set('trust proxy', 1);

// Private deployment gate. All API and static routes require authentication when configured.
const accessToken=process.env.SEO_ACCESS_TOKEN?.trim();
if(process.env.NODE_ENV==='production' && (!accessToken || accessToken.length<24)) throw Error('Production requires SEO_ACCESS_TOKEN (at least 24 characters).');
app.use((req,res,next)=>{
 if(!accessToken)return next();
 const expected=Buffer.from('Basic '+Buffer.from('seo:'+accessToken).toString('base64'));
 const actual=Buffer.from(req.headers.authorization||'');
 if(actual.length!==expected.length||!crypto.timingSafeEqual(actual,expected)){res.set('WWW-Authenticate','Basic realm="SEO Workspace"');return res.status(401).send('Authentication required');}
 if(req.method!=='GET' && req.method!=='HEAD' && req.headers['sec-fetch-site']==='cross-site')return res.status(403).json({error:'Cross-site request denied'});
 next();
});
app.use(express.json({ limit: '15mb' }));
registerWordPress(app);
registerWorkspace(app);

// In-memory store for active crawl jobs and recent audits (also mirrored client-side in localStorage)
interface StoredJob {
  jobId: string;
  controller: AbortController;
  progress: CrawlProgress;
  auditId?: string;
  error?: string;
}

const activeJobs = new Map<string, StoredJob>();
const auditStore = new Map<string, AuditResult>();
const MAX_STORED_AUDITS = 20;

function storeAudit(audit: AuditResult): void {
  if (auditStore.size >= MAX_STORED_AUDITS) {
    const oldestKey = auditStore.keys().next().value;
    if (oldestKey) auditStore.delete(oldestKey);
  }
  auditStore.set(audit.id, audit);
}

// Health / capability probe (does not expose secrets)
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    geminiConfigured: Boolean((process.env.GEMINI_API_KEY?.trim() || process.env.SEO_GEMINI_API_KEY?.trim())),
    pageSpeedKeyConfigured: Boolean(process.env.PAGESPEED_API_KEY?.trim()),
    maxCrawlPages: 200,
    readOnlyDefault: true,
    reportsAvailable: REPORT_CATALOG.length,
    specialistsAvailable: Object.keys(SPECIALIST_META).length,
  });
});

// Start asynchronous crawl job
const StartCrawlSchema = z.object({
  seedUrl: z.string().min(1).max(2048),
  maxPages: z.number().int().min(1).max(200).optional(),
  rateLimitMs: z.number().int().min(0).max(5000).optional(),
  timeoutMs: z.number().int().min(2000).max(30000).optional(),
  respectRobots: z.boolean().optional(),
  checkExternalLinks: z.boolean().optional(),
  stripTrackingParams: z.boolean().optional(),
  baselineAuditId: z.string().optional(),
});

app.post('/api/crawl/start', (req, res) => {
  const parsed = StartCrawlSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid crawl options.', details: parsed.error.flatten() });
    return;
  }

  let safeUrl: URL;
  try {
    safeUrl = validateCrawlUrlSyntax(parsed.data.seedUrl);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid URL' });
    return;
  }

  const jobId = crypto.randomUUID();
  const controller = new AbortController();
  const maxPages = parsed.data.maxPages ?? DEFAULT_CRAWL_OPTIONS.maxPages;

  const initialProgress: CrawlProgress = {
    jobId,
    status: 'running',
    phase: 'init',
    message: `Preparing crawl for ${safeUrl.hostname}…`,
    discoveredCount: 1,
    crawledCount: 0,
    errorCount: 0,
    maxPages,
    startedAt: new Date().toISOString(),
  };

  const job: StoredJob = { jobId, controller, progress: initialProgress };
  activeJobs.set(jobId, job);

  // Fire-and-forget background execution inside server process
  void (async () => {
    try {
      const audit = await runCrawlAudit({
        jobId,
        signal: controller.signal,
        options: {
          ...DEFAULT_CRAWL_OPTIONS,
          seedUrl: safeUrl.toString(),
          maxPages,
          rateLimitMs: parsed.data.rateLimitMs ?? DEFAULT_CRAWL_OPTIONS.rateLimitMs,
          timeoutMs: parsed.data.timeoutMs ?? DEFAULT_CRAWL_OPTIONS.timeoutMs,
          respectRobots: parsed.data.respectRobots ?? true,
          checkExternalLinks: parsed.data.checkExternalLinks ?? false,
          stripTrackingParams: parsed.data.stripTrackingParams ?? true,
        },
        onProgress: (p) => {
          job.progress = p;
        },
      });

      if (parsed.data.baselineAuditId && auditStore.has(parsed.data.baselineAuditId)) {
        const baseline = auditStore.get(parsed.data.baselineAuditId)!;
        audit.regression = computeRegressionDiff(baseline, audit);
      }

      storeAudit(audit);
      job.auditId = audit.id;
      job.progress = audit.progress;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Crawl failed unexpectedly.';
      job.error = msg;
      job.progress = {
        ...job.progress,
        status: 'failed',
        phase: 'done',
        finishedAt: new Date().toISOString(),
        message: msg,
      };
    }
  })();

  res.status(202).json({ jobId, progress: initialProgress });
});

app.get('/api/crawl/:jobId/status', (req, res) => {
  const job = activeJobs.get(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Crawl job not found.' });
    return;
  }
  res.json({
    jobId: job.jobId,
    progress: job.progress,
    auditId: job.auditId ?? null,
    error: job.error ?? null,
  });
});

app.post('/api/crawl/:jobId/cancel', (req, res) => {
  const job = activeJobs.get(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Crawl job not found.' });
    return;
  }
  job.controller.abort();
  res.json({ ok: true, message: 'Cancellation requested.' });
});

app.get('/api/audits', (_req, res) => {
  const items = Array.from(auditStore.values())
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((a) => ({
      id: a.id,
      domain: a.domain,
      seedUrl: a.seedUrl,
      mode: a.mode,
      createdAt: a.createdAt,
      summary: a.summary,
    }));
  res.json({ audits: items });
});

app.get('/api/audits/:id', (req, res) => {
  const audit = auditStore.get(req.params.id);
  if (!audit) {
    res.status(404).json({ error: 'Audit not found in server memory. Upload/re-run or restore from browser history.' });
    return;
  }
  res.json({ audit });
});

// Allow client to sync a saved audit from localStorage back into server memory for AI/reports
app.post('/api/audits/sync', (req, res) => {
  const audit = req.body?.audit as AuditResult | undefined;
  if (!audit || typeof audit.id !== 'string' || !Array.isArray(audit.pages)) {
    res.status(400).json({ error: 'Invalid audit payload.' });
    return;
  }
  storeAudit(audit);
  res.json({ ok: true, id: audit.id });
});

// Offline HTML import audit
const OfflineImportSchema = z.object({
  domain: z.string().min(1).max(255),
  documents: z
    .array(
      z.object({
        url: z.string().min(1).max(2048),
        html: z.string().max(3_000_000),
        status: z.number().int().min(0).max(599).optional(),
        contentType: z.string().optional(),
      })
    )
    .min(1)
    .max(50),
});

app.post('/api/audit/offline-html', (req, res) => {
  const parsed = OfflineImportSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid HTML import payload.', details: parsed.error.flatten() });
    return;
  }
  try {
    const audit = runOfflineHtmlAudit(parsed.data);
    storeAudit(audit);
    res.json({ audit });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to parse HTML import.' });
  }
});

// Regression comparison
app.post('/api/audit/regression', (req, res) => {
  const baseline = req.body?.baseline as AuditResult | undefined;
  const current = req.body?.current as AuditResult | undefined;
  if (!baseline || !current || !Array.isArray(baseline.pages) || !Array.isArray(current.pages)) {
    res.status(400).json({ error: 'Both baseline and current audit objects are required.' });
    return;
  }
  const diff = computeRegressionDiff(baseline, current);
  res.json({ diff });
});

// Reports export (supports passing audit directly if server restarted)
const ReportSchema = z.object({
  auditId: z.string().optional(),
  audit: z.any().optional(),
  type: z.enum([
    'complete-audit',
    'technical-seo',
    'keyword-research',
    'on-page-seo',
    'content-strategy',
    'competitor-analysis',
    'schema-report',
    'internal-linking',
    'implementation-tracker',
    'final-client',
  ]),
  tasks: z.array(z.any()).optional(),
  externalSummary: z.record(z.string(), z.unknown()).optional(),
});

app.post('/api/reports/generate', (req, res) => {
  const parsed = ReportSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid report request.' });
    return;
  }
  const audit =
    (parsed.data.auditId ? auditStore.get(parsed.data.auditId) : undefined) ??
    (parsed.data.audit as AuditResult | undefined);

  if (!audit || !Array.isArray(audit.pages)) {
    res.status(404).json({ error: 'Audit data not available. Run an audit first.' });
    return;
  }
  const report = buildReport(
    audit,
    parsed.data.type as ReportType,
    (parsed.data.tasks as ImplementationTask[]) ?? [],
    parsed.data.externalSummary ?? {}
  );
  res.json({ report });
});

// PageSpeed Insights proxy & Lighthouse JSON parser
app.post('/api/pagespeed/analyze', async (req, res) => {
  const schema = z.object({
    url: z.string().min(1).max(2048),
    strategy: z.enum(['mobile', 'desktop']).default('mobile'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Valid URL and strategy are required.' });
    return;
  }
  try {
    const metrics = await fetchPageSpeedInsights(parsed.data.url, parsed.data.strategy);
    res.json({ metrics });
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Unable to reach PageSpeed Insights API.',
    });
  }
});

app.post('/api/pagespeed/parse', (req, res) => {
  const payload = req.body?.payload as Record<string, unknown> | undefined;
  const strategy = req.body?.strategy === 'desktop' ? 'desktop' : 'mobile';
  if (!payload || typeof payload !== 'object') {
    res.status(400).json({ error: 'Lighthouse or PageSpeed JSON payload is required.' });
    return;
  }
  try {
    const metrics = parseLighthouseOrPsiJson(payload, '', 'uploaded-json', strategy);
    res.json({ metrics });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to parse JSON report.' });
  }
});

// Gemini Multi-Specialist Workflow
const SpecialistSchema = z.object({
  role: z.enum([
    'technical',
    'keywords',
    'onpage',
    'content',
    'competitors',
    'schema',
    'internal-links',
    'quality-reviewer',
  ]),
  auditId: z.string().optional(),
  audit: z.any().optional(),
  externalContextSummary: z.string().max(4000).optional(),
});

app.post('/api/ai/specialist', async (req, res) => {
  const parsed = SpecialistSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid specialist workflow request.' });
    return;
  }
  const audit =
    (parsed.data.auditId ? auditStore.get(parsed.data.auditId) : undefined) ??
    (parsed.data.audit as AuditResult | undefined);

  if (!audit || !Array.isArray(audit.pages)) {
    res.status(404).json({ error: 'Run or import an SEO audit before invoking AI specialists.' });
    return;
  }

  try {
    const result = await runSpecialistWorkflow(
      audit,
      parsed.data.role as SpecialistRole,
      parsed.data.externalContextSummary
    );
    if (auditStore.has(audit.id)) {
      const target = auditStore.get(audit.id)!;
      target.specialistNotes = target.specialistNotes ?? {};
      target.specialistNotes[parsed.data.role] = {
        role: parsed.data.role,
        title: SPECIALIST_META[parsed.data.role].title,
        status: 'completed',
        content: result.content,
        evidenceUsedCount: result.evidenceUsedCount,
        model: result.model,
        generatedAt: new Date().toISOString(),
      };
    }
    res.json({
      role: parsed.data.role,
      title: SPECIALIST_META[parsed.data.role].title,
      generatedAt: new Date().toISOString(),
      ...result,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Gemini specialist analysis failed.';
    res.status(500).json({ error: msg });
  }
});

app.post('/api/seo/research', async (req,res) => {
  const parsed=z.object({auditId:z.string(),kind:z.enum(['keywords','competitors','backlinks','plan']),target:z.string().max(500).default('')}).safeParse(req.body);
  if(!parsed.success) {res.status(400).json({error:'Invalid research request'});return;}
  const audit=auditStore.get(parsed.data.auditId);
  if(!audit){res.status(404).json({error:'Run a fresh audit first; server audit unavailable.'});return;}
  try {res.json(await research(audit,parsed.data.kind,parsed.data.target));}
  catch(e){res.status(502).json({error:e instanceof Error?e.message:'Research failed'});}
});

app.post('/api/seo/agent-run', async (req,res)=>{
 const p=z.object({auditId:z.string(),target:z.string().max(500).default(''),projectId:z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).optional(),tools:z.array(z.enum(['keywords','competitors','backlinks','plan'])).min(1).max(4)}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:'Invalid agent request'});
 const audit=auditStore.get(p.data.auditId);if(!audit)return res.status(404).json({error:'Run a fresh audit first'});
 let context:unknown;
 if(p.data.projectId){if((process.env.SEO_ACCESS_TOKEN?.trim().length||0)<24)return res.status(403).json({error:'Private workspace requires access token'});try{const project=workspaceStore().read(p.data.projectId);if(!project)return res.status(404).json({error:'Save project in Settings first'});context=researchContext(project,p.data.target+' '+p.data.tools.join(' '));}catch{return res.status(400).json({error:'Unable to load project context'});}}
 const controller=new AbortController();res.on('close',()=>controller.abort());
 res.set({'Content-Type':'application/x-ndjson','Cache-Control':'no-store','X-Accel-Buffering':'no'});res.flushHeaders();
 const emit=(event:object)=>{if(!res.destroyed)res.write(JSON.stringify(event)+'\n');};
 try { const result=await executeAdaptive([...new Set(p.data.tools)].map(kind=>({name:kind,description:kind,run:(target:string)=>research(audit,kind,target,context)})),p.data.target,(remaining,history)=>chooseResearchTool(p.data.target,remaining,history,context),emit,controller.signal);
 emit({status:'finished',summary:result.status}); } catch { emit({status:'failed',error:'Agent execution failed'}); } finally { if(!res.destroyed)res.end(); }
});

// Gemini SEO Assistant Chat
const ChatSchema = z.object({
  question: z.string().min(1).max(3000),
  auditId: z.string().optional(),
  audit: z.any().optional(),
  history: z
    .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(4000) }))
    .max(20)
    .optional(),
});

app.post('/api/ai/chat', async (req, res) => {
  const parsed = ChatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Valid question is required.' });
    return;
  }
  const audit =
    (parsed.data.auditId ? auditStore.get(parsed.data.auditId) : undefined) ??
    (parsed.data.audit as AuditResult | undefined) ??
    null;

  try {
    const reply = await runSeoAssistantChat({
      audit,
      question: parsed.data.question,
      history: parsed.data.history ?? [],
    });
    res.json(reply);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Gemini chat request failed.';
    res.status(500).json({ error: msg });
  }
});

// Gemini Safe Patch Proposal Generator (read-only proposal requiring approval)
const PatchSchema = z.object({
  auditId: z.string().optional(),
  audit: z.any().optional(),
  affectedUrl: z.string().min(1).max(2048),
  issue: z.string().min(1).max(500),
  recommendedFix: z.string().min(1).max(1000),
  platform: z.enum(['html', 'wordpress']).default('html'),
});

app.post('/api/ai/patch', async (req, res) => {
  const parsed = PatchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid patch proposal request.' });
    return;
  }
  const audit =
    (parsed.data.auditId ? auditStore.get(parsed.data.auditId) : undefined) ??
    (parsed.data.audit as AuditResult | undefined);

  if (!audit || !Array.isArray(audit.pages)) {
    res.status(404).json({ error: 'Run or import an audit first to generate code patches.' });
    return;
  }
  try {
    const proposal = await generatePatchProposal({
      audit,
      affectedUrl: parsed.data.affectedUrl,
      issue: parsed.data.issue,
      recommendedFix: parsed.data.recommendedFix,
      platform: parsed.data.platform,
    });
    res.json({ proposal });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to generate patch proposal.' });
  }
});

// Mount Vite dev server or production static assets
const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const isProd = process.env.NODE_ENV === 'production';

async function start() {
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (!fs.existsSync(path.join(distDir,'index.html'))) throw Error('Production build missing; run npm run build first.');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api/')) return next();
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Autonomous SEO Employee Pro listening on http://localhost:${PORT}`);
  });
}

start().catch((err) => {
  console.error('Server failed to start:', err);
  process.exit(1);
});
