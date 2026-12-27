import { writeFileSync } from 'node:fs';
import { renderRoutes } from '../common/routes.js';

const output = new URL('./routes.js', import.meta.url);
writeFileSync(output, '// 自动生成，请运行 node deploy/worker/generate-routes.js 更新。\n' + renderRoutes());
console.log('Generated deploy/worker/routes.js');
