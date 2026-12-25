import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  plugins: [{
    name: 'preload-campus',
    apply: 'build',
    transformIndexHtml(_, { bundle, chunk }) {
      if (!bundle || !chunk) return;
      // 默认页必用 3D：在解析 HTML 时并行下载，仍由动态导入执行。
      const scene = chunk.dynamicImports.map(file => bundle[file])
        .find(item => item.type === 'chunk' && item.name === 'CampusScene');
      if (!scene || scene.type !== 'chunk') return;
      return [scene.fileName, ...scene.imports]
        .filter(file => !chunk.imports.includes(file))
        .map(file => ({
          tag: 'link',
          attrs: { rel: 'modulepreload', crossorigin: true, href: `./${file}` },
        }));
    },
  }],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'three-core', test: (id) => id.replaceAll('\\\\', '/').endsWith('/three/build/three.core.js') },
            { name: 'three-renderer', test: (id) => id.replaceAll('\\\\', '/').endsWith('/three/build/three.module.js') },
          ],
        },
      },
    },
  },
});
