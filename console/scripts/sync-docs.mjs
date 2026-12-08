/**
 * 把仓库里的 TURN 运维文档复制到控制台静态目录，构建后由 Worker 资源层同源提供。
 *
 * 为什么复制而不是外链 GitHub：fork 或私有部署时仓库地址会变，控制台里指向 docs/RELAY-TURN.md
 * 的链接必须始终能打开；源文件仍然只有 docs/ 里那一份，这里是构建产物（已在 .gitignore 里）。
 */
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, '..', '..', 'docs', 'RELAY-TURN.md');
const target = join(here, '..', 'public', 'docs', 'relay-turn.md');

await mkdir(dirname(target), { recursive: true });
await copyFile(source, target);
console.log(`[sync-docs] ${source} -> ${target}`);
