import { defineConfig } from 'vitest/config'

// 全局 NODE_ENV 必须钉成 test：react 的入口（index.js）按它分支，production 构建
// 不导出 act → RTL 在 render() 上直接崩（React.act is not a function）。Vitest 只在
// NODE_ENV **未设置**时才补 test，本机/某些 CI 镜像带着全局 production 走进来时，
// 这个赋值是唯一能拦住它的地方（必须在任何测试模块被加载前生效）。
process.env.NODE_ENV = 'test'

// 测试环境按被测面拆分——曾经整套 vitest.config 只给一个全局 jsdom，是全红的根因：
// - node 环境：service/、shared/ 的逻辑测试与「spawn 子进程起真实 HTTP 服务」的
//   契约测试。它们（连同传递 import 进来的宿主 src/core 链）大量 import node 内建
//   （node:os / node:fs / node:crypto / node:child_process），jsdom 环境下 vite 把
//   这些模块浏览器化成空壳，具名导出（tmpdir / randomUUID / …）直接是 undefined。
// - jsdom 环境：面板/状态区的 DOM 测试（*.test.tsx），需要 setup.ts 里的
//   act 环境标记、RTL cleanup 和 jsdom 缺失的布局/ResizeObserver 垫片——这些
//   在纯 node 环境下没有 Element/document，不能共用。
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'dom',
          environment: 'jsdom',
          include: ['src/**/*.test.tsx'],
          setupFiles: ['src/test/setup.ts'],
          globals: false,
          css: false,
        },
      },
      {
        test: {
          name: 'node',
          environment: 'node',
          include: ['src/**/*.test.ts'],
          globals: false,
          css: false,
        },
      },
    ],
  },
})
