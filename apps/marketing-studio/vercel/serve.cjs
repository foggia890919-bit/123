const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

module.exports = async function serve(req, res) {
  const {handle} = await import('./api/gateway.js');
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
  const options = { method: req.method, headers };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    options.body = Readable.toWeb(req);
    options.duplex = 'half';
  }
  const request = new Request('https://' + req.headers.host + req.url, options);
  const response = await handle(request);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) await pipeline(Readable.fromWeb(response.body), res);
  else res.end();
};
