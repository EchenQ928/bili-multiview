import { createViewer } from './app.mjs';

const viewer = createViewer({ dev: process.argv.includes('--dev') });
try {
  const url = await viewer.listen(Number(process.env.PORT || 3457));
  console.log('观赛台已启动', url);
  process.send?.({ type: 'ready', url });
} catch (error) {
  console.error(
    error.code === 'EADDRINUSE'
      ? '观赛端口已被占用，请关闭已有实例或更换端口。'
      : '观赛台启动失败，请运行 npm run setup。',
  );
  process.exitCode = 1;
  await viewer.close();
}

async function stop() {
  const deadline = setTimeout(() => process.exit(1), 4500).unref();
  await viewer.close();
  clearTimeout(deadline);
  if (process.connected) process.disconnect();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
if (process.send) process.once('disconnect', stop);
