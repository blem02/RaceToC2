// REQ-UI-PREVIEW-01
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

const port = process.env.PORT || 3000;
const page = ['index.html', 'text/html; charset=utf-8'];
const routes = new Map([
  ['/', page],
  ['/index.html', page],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/assets/reading-spiral.png', ['../../assets/reading-spiral.png', 'image/png']],
]);

// REQ-UI-PREVIEW-01
const server = http.createServer(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  const asset = routes.get(req.url.split('?')[0]);
  if (!asset) {
    res.writeHead(404).end();
    return;
  }

  const [filename, contentType] = asset;
  try {
    const body = await fs.readFile(path.join(__dirname, filename));
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (error) {
    console.error(`Could not read preview file ${filename}`, error);
    res.writeHead(500).end();
  }
});

// REQ-UI-PREVIEW-01
server.listen(port, '127.0.0.1', () => {
  console.log(`UI preview at http://localhost:${port}/`);
});
