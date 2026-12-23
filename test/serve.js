const http = require('http'), fs = require('fs'), path = require('path'), { execFile } = require('child_process');
const g = require('../graph');
const root = path.join(__dirname, '..');
const types = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.mp3':'audio/mpeg', '.wav':'audio/wav', '.png':'image/png' };
http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/render') {
    let body=''; req.on('data', d => body += d); req.on('end', () => {
      const job = JSON.parse(body);
      const { graph } = g.buildFilter(job.segments, job.fx, job.srcRate, true);
      const out = path.join(require('os').tmpdir(), 'ac_test_prev.wav');
      execFile('ffmpeg', ['-hide_banner','-y','-i',path.join(__dirname,'test.mp3'),'-filter_complex',graph,'-map','[out]','-c:a','pcm_s16le','-f','wav',out], (err, _o, se) => {
        if (err) { res.writeHead(500); res.end(se); return; }
        res.writeHead(200, {'Content-Type':'audio/wav'}); fs.createReadStream(out).pipe(res);
      });
    }); return;
  }
  let p = decodeURIComponent(req.url.split('?')[0]); if (p === '/') p = '/index.html';
  const f = path.join(root, p);
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(404); res.end(); return; }
    if (p === '/index.html') data = Buffer.from(data.toString().replace('<script src="renderer.js">', '<script src="/test/mock.js"></script><script src="renderer.js">').replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, ''));
    res.writeHead(200, {'Content-Type': types[path.extname(f)] || 'application/octet-stream'}); res.end(data);
  });
}).listen(5178, () => console.log('http://localhost:5178'));
