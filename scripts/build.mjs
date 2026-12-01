/**
 * 构建 Client 面：把 src/client.js 打成 `lib/client.js`，外壳与参考插件
 * （dsh-skill-experts / dsh-custom-env）一致：`window.__ModuleLoader__.load({ id, factory: (require) => … })`，
 * format cjs。
 *
 * 预览用的 pdfjs / SheetJS 与 pdf.worker 源码都不进 bundle：它们在 `vendor/` 里随包发布，
 * 由宿主 `/api/remote-peers/asset` 路由按需提供，首屏只加载插件自身代码。
 *
 * `--minify` 供 `prepack` 使用：发布包里的产物压缩，仓库与本地开发不压缩。
 */
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
mkdirSync(join(root, 'lib'), { recursive: true })

const result = await esbuild.build({
  absWorkingDir: root,
  entryPoints: [join(root, 'src', 'client.js')],
  outfile: join(root, 'lib', 'client.js'),
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  minify: process.argv.includes('--minify'),
  sourcemap: false,
  // 宿主注入的模块保持外部引用。
  external: [
    'react',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
    'react-dom',
    'react-dom/client',
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-api-remotes/client',
    '@deepseek-ai/dsh-client-locale/client',
    '@deepseek-ai/dsh-client-ui-layout/client',
    '@deepseek-ai/dsh-client-ui-renderer/client',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-slots',
  ],
  logLevel: 'info',
  banner: {
    js: [
      'window.__ModuleLoader__.load({',
      '  id: "dsh-remote-peers",',
      '  factory: (require) => {',
      'var module = { exports: {} };',
      'var exports = module.exports;',
      'Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });',
    ].join('\n'),
  },
  footer: {
    js: 'return module.exports;\n  },\n});',
  },
})

if (result.errors.length > 0) {
  process.exitCode = 1
} else {
  process.stdout.write('build: wrote lib/client.js\n')
}
