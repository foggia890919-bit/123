const security = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

export const agentFiles = ['agents.py','catalog.py','legacy.py','providers.py','runtime.py','studio_context.py','schema.sql']
  .map(name => 'agent_control/' + name);
export const cronPath = '/api/agent-control-wake';
export const config = {
  ...(process.env.STUDIO_AGENT_CRON_ENABLED === '1' ? {crons:[{path:cronPath,schedule:'*/5 * * * *'}]} : {}),
  regions: ['icn1'],
  builds: [
    { src: 'package.json', use: '@vercel/static-build', config: { distDir: 'studio-dist', framework: null } },
    { src: 'api/gateway.js', use: '@vercel/node', config: {
      includeFiles: ['adops.py','engine.py','media_provider.py','platform_store.py','production.py','provider.py',
        'security.py','server.py','taxonomy.py','requirements.txt','vercel.mjs',...agentFiles,
        'static/index.html','static/studio.js','static/studio.css','static/control-center.js','cloud/sandbox.mjs','cloud/bootstrap.sh'],
      maxDuration: 300, supportsResponseStreaming: true,
    } },
  ],
  routes: [
    { src: '^/(api/.*|files/.*|backups/.*)$', dest: '/api/gateway?studio_path=$1' },
    { src: '^/(?:index\\.html)?$', dest: '/index.html', headers: {
      ...security, 'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    } },
    { handle: 'filesystem' },
    { src: '.*', status: 404 },
  ],
};
