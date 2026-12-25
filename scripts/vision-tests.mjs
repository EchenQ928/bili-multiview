import { installedPython } from '../server/runtime.mjs';
import { PROJECT_ROOT } from '../server/storage.mjs';
import { run } from './process.mjs';

try {
  await run(
    installedPython(),
    ['-E', '-s', '-X', 'utf8', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
    { cwd: PROJECT_ROOT },
  );
} catch (error) {
  console.error(error.code === 'ENOENT' ? '请先运行 npm run setup 安装识图环境。' : '识图测试未通过。');
  process.exitCode = 1;
}
