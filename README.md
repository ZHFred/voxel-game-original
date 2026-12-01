# voxel-game-original

体素世界引擎演示（桌面版名称：体素引擎原始版）。这是一套用 TypeScript、Vite、three.js 和 Rapier3d 写的体素花园与无限地形项目。

## 运行

需要已安装 Node.js。在项目目录执行：

`
npm install
npm run dev
`

然后用浏览器打开终端里给出的本地地址。

- 花园场景：直接打开即可。
- 无限地形：在地址后加上 `?world=terrain`。

构建网页版：

`
npm run build
npm run preview
`

## 桌面版

desktop/ 目录是 Electron 桌面封装。可执行文件由构建脚本生成，不在本仓库中。在 desktop/ 目录按该目录下 package.json 的 uild 脚本打包即可。

## 说明

仓库只包含源代码和开发工具，不包含 
ode_modules、网页构建产物 dist/、桌面发行目录 
elease/，以及超过 GitHub 单文件限制的 .exe 安装包。
