const security = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

export const config = {
  regions: ['icn1'],
  builds: [
    { src: 'package.json', use: '@vercel/static-build', config: { distDir: 'studio-dist', framework: null } },
    { src: 'api/gateway.js', use: '@vercel/node', config: {
      includeFiles: ['*.py', 'requirements.txt', 'static/**', 'cloud/**'],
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
