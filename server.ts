import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createApp } from './server/app.ts';
import { getServerConfig } from './server/config.ts';

async function startServer() {
  const app = createApp();
  const cfg = getServerConfig();

  if (process.env['NODE_ENV'] !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    const indexPath = path.join(distPath, 'index.html');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
    }
    app.get(/.*/, (_req, res) => {
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
        return;
      }
      res.status(503).json({
        status: 'BLOCKED',
        error: 'Production frontend bundle (dist/index.html) is missing. Run npm run build first.',
      });
    });
  }

  app.listen(cfg.port, '0.0.0.0', () => {
    console.log(`NOVA YOUTUBE AI server listening on http://0.0.0.0:${cfg.port}`);
  });
}

startServer();
