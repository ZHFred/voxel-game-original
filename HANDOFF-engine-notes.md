# voxel-game 交接记录

(不在仓库里，不是项目文档。标准：没有上下文的人靠这份记录 + 磁盘上的代码能接手。每到一个里程碑就更新。)

## 0. 任务与硬约束

- 项目根：`F:\Cursor\voxel-game`（TypeScript strict + Vite 8 + three 0.187 + Rapier3d 0.21）。我是子代理，协调方转述用户需求；每轮最后一条回复是协调方唯一能看到的东西。
- 用户原始需求：一眼像 3A 演示的体素世界：流式地形、胶囊玩家(走/跳/贴墙/上台阶/不穿模)、可编辑体素(网格+碰撞同步)、动态刚体(箱子/碎片/投掷物/堆叠/爆炸推开)、爆炸 API(半径删方块+径向冲量+碎片)、射线(方块 DDA + Rapier)、调试面板(碰撞线框、统计、GPU/CPU 帧耗时)。三档预设 低/高/极限，默认极限，启动按 hardwareConcurrency + GPU 名给建议。极限档：程序化 PBR、4 级联 CSM(每级 4096²)+软 PCF、GTAO(半分辨率+模糊)、泛光、ACES、体积雾/光柱(半分辨率步进)、SSR(水面/湿地)、TAA(禁止明显闪烁)、雨雪、昼夜、上千刚体。性能：极限档 2560×1440 平均 ≥120 FPS、1% low ≥60(1% low = 1000/最慢 1% 帧时间均值)；压力测试顶满 5080(nvidia-smi 验证)。达不到就如实报数字，不许悄悄降画质。
- **目标已变更三次，最新(6:37)为准**：观感目标 = 参考视频 `D:\Claude\vedio download\Download\fable5.2 体素花园 [1080P高清].mp4`（英式围墙花园微缩景，体素极小）。0.25 m 方案作废。优先级：先做**有边界的花园尺度精细场景**（能走、能破坏、能建造），无限地形排后（数据结构别挡流式/LOD 的路，但现在不为“无限”付额外工作量）。其余能力与点名的渲染特性、性能指标都保留，按新尺度重新设计。场景主题暂定江南园林（只是选测试样本的提示）。
- 约束：全部程序化（运行时不加载外部贴图/模型/HDR/字体/CDN；npm 依赖除外，Rapier wasm 随构建打包）；界面简体中文、预设名“低/高/极限”、标识符英文；不建 README/文档，操作说明做应用内帮助浮层；不 git commit/push，加 `.gitignore`；项目文件只写 `F:\Cursor\voxel-game`，临时产物放 `%TEMP%\voxel-game-verify\`；不做全局安装、不改系统设置；验证用自动化浏览器(cursor-ide-browser 或 playwright-core 驱动已装 Chrome)，**不用接管真实鼠标键盘的桌面控制工具**；结束前关掉自己起的 dev server/浏览器；不碰 `F:\Cursor\fable`；不碰用户的其它进程（`F:\DSH\ds\WorldX\client` 的 vite PID 14060、`F:\DSH\...` 下的 SnowLuma / WorldX server 等）。
- 过程规则：用量是硬约束（5:47 那轮被额度切断），每轮要短；不为打磨起子代理；不建 Canvas；切换大阶段时用 UpdateCurrentStep。
- 最终报告结构：1 运行方式；2 架构概览；3 需求对照(已实现并运行时验证/已实现未验证/部分/未实现+依据)；4 实测性能(三档 avg/1% low、CPU/GPU 帧耗时、测量条件、压力测试 nvidia-smi)；5 偏差与替用户做的决定；6 已知问题与下一步；7 截图绝对路径。另需：最终体素尺寸及数据、远景方案与半径、返工说明、场景阶段接口与预算。“亲眼在运行时确认”与“推断”必须分开写。

## 1. 机器事实

Windows 10.0.26100、PowerShell、Node 24.22、npm 11.19(安装 5–7 分钟)；Ryzen 7 9700X(8C/16T)；RTX 5080 16 GB(功耗上限 399.6 W，空闲 ≈6%/17 W)；显示器 2560×1600@119Hz；Chrome 157 `C:\Program Files\Google\Chrome\Application\chrome.exe`；`rg`/`ffmpeg`/`ffprobe` 在 PATH。Grep 工具不搜 node_modules(用 `rg --no-ignore`)。

## 2. 已实测的结论

**WebGL(headless Chrome 157，`tools/lib/browser.mjs`)**：渲染器 `ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 (0x00002C02) Direct3D11 vs_5_0 ps_5_0, D3D11)`，WebGL2；rAF 默认 120.8 Hz，加 `--disable-frame-rate-limit --disable-gpu-vsync` 后 8511 Hz；`multiDrawArraysWEBGL` + `gl_VertexID` + `texelFetch(RGBA32UI)` 顶点拉取像素级正确(gl_VertexID 含 first)；扩展齐全(EXT_disjoint_timer_query_webgl2、EXT_color_buffer_float、EXT_clip_control、WEBGL_multi_draw、各向异性 16…)；8192² 深度 FBO 可用；maxTextureSize 16384、max3D 2048、maxDrawBuffers 8；`crossOriginIsolated` 需 COOP/COEP(已在 vite.config.ts)。

**three r187**：PCFSoftShadowMap 已移除；自带 CSM 固定 2 级 → 决定 WebGLRenderer + 完全自写延迟管线(RawShaderMaterial GLSL3 + MRT)，软 PCF 用硬件比较采样自写多抽头(要作为偏差上报)。`count:0` 的纯深度 RT 不支持(用 R8 颜色附件 + colorWrite:false)。多重绘制走 BatchedMesh 路径(`isBatchedMesh=true` + `_multiDrawStarts/_multiDrawCounts/_multiDrawCount`)。程序 info log 非空会 console.warn(避开 HLSL 翻译警告：分支/循环里用 textureLod/textureGrad、pow 底非负、变量初始化；`packed` 是保留字)。`setRenderTarget` 会重置材质缓存。只分配的 DataTexture：`source.dataReady=false; needsUpdate=true; renderer.initTexture(tex)` 后用原生 `gl.texSubImage2D`，完事 `renderer.resetState()`。

**Rapier 0.21(Node 实验，当时 1 m 体素)**：原生 `voxels` 形状可用：`ColliderDesc.voxels(Int32Array, {x,y,z})`，`setVoxel` ≈1.85 µs/次且会唤醒静止刚体，`combineVoxelStates(other, shift…)` 消除接缝幽灵碰撞；4096 壳体素的 collider 建 ≈0.46 ms。**崩溃**：动态 `ball` 对 `voxels` 在分离/滚落时 wasm panic(10/10，simd 与标量都有)，其它形状 0/10；panic 后 wasm 实例报废 → 体素地形上永不用 ball(含 ball 形状查询)，球形投掷物用凸包(斐波那契球 ≈42 点)。内置 KCC autostep 不可用(抖动、慢速/斜向失败、跳+autostep 能爬 2 格墙) → 已验证的自写上台阶：`computeColliderMovement` 后若水平位移 < 期望 60% 且(着地或上一帧着地)且 vy ≤ 0：castShape 上 H、前 D=R+offset+0.08、下；落点 normal.y > 0.7 且台阶高 ∈ (0.05, H] 才接受。KCC：`createCharacterController(0.02)`、`enableSnapToGround(0.3)`、kinematicPositionBased、`capsule(0.55, 0.35)`；重力 25、跳 v≈8.06、走 5.5/跑 8.5 m/s。物理耗时(simd)：1000/2000/3000 个同时活跃刚体 ≈3.1/7.3/13.0 ms/步 → 物理放 Web Worker，60 Hz 固定步 + 快照插值。

## 3. 架构决定(在视频目标之前定的，仍大体适用)

相机相对渲染(double 相机位置；shader 里 `uCamVoxel: ivec3` + `uCamFrac: vec3` 做整数精确相减)；帧 = 天空 LUT + 光照探针 → 阴影图集(以相机为中心的同心级联，光空间纹素对齐，远级联错帧刷新) → G-buffer MRT → 半分辨率 GTAO+双边模糊 → 延迟光照 → 半分辨率 SSR → 半分辨率体积雾 → 合成 → TAA(Halton 抖动、速度重投影、YCoCg 方差裁剪) → 泛光 → ACES+自动曝光+抖动。地形合批 = 顶点拉取：每个单位面一条 RGBA32UI 记录，VS 由 `gl_VertexID/6` 还原四边形，一次 multiDraw。

## 4. 磁盘现状(`F:\Cursor\voxel-game`)

- `src/main.ts` 仍是 1 行占位，**没有任何东西端到端跑起来过**。
- 可直接复用：`package.json`、`tsconfig.json`、`vite.config.ts`、`index.html`、`.gitignore`、`public/favicon.svg`、`tools/lib/browser.mjs`(playwright-core 启动器)、`src/core/noise.ts`、`src/settings.ts`(预设数值要按新尺度重调)、`src/game/environment.ts`(昼夜/天气)、`src/render/camera.ts`、`src/render/csm.ts`、`src/render/shaders/{common,sky,lighting}.ts`(未在真 GPU 上编译过)。
- 要改：`src/render/terrainBatch.ts`、`src/render/shaders/terrain.ts`(1 m 体素 + 纹理数组版)、`src/ui/*`(UI 子代理产物，tsc 干净但没接进引擎；host 契约要加笔刷/调色板)。
- 基本作废：`src/config.ts`、`src/world/*`(1 m 体素世界层，从没跑过；mesher 的 AO 逻辑、DDA、行对齐的 quad 拼接仍可借鉴)、`src/render/materials/*`(22/34 个程序化 PBR 材质；新目标下材质 = 每体素颜色 + 粗糙/金属/自发光，这套纹理库基本用不上；`library.ts(502)` 是项目里唯一的 tsc 错误)。
- `tools/scratch/`：全是草稿(probe、rapier-*.mjs、ui/、materials/)，交付前删。
- 参考帧：`%TEMP%\voxel-game-verify\ref\`。

## 5. 当前轮(6:37 指令)：短的可行性验证，然后收工汇报

要回答的五件事：1 自己看视频估体素尺寸(用已知尺寸的物体)并列出“这个效果”的构成；2 在本机实测一块代表性高密度样本(花草灌木、砖墙和铺地、一棵树)在 2560×1440 带太阳阴影下的面数/帧时间/内存/显存/生成与网格化耗时，判断哪种渲染+存储方案能把几十米场景跑到 120 FPS；3 这个尺度下的物理方案；4 现有代码盘点；5 分阶段计划、粗略工作量、推荐体素尺寸，以及如果“视频效果 + 全部点名特性 + 120 FPS”在浏览器里不能同时成立，直说哪个要让、让多少。

状态：**本轮已完成并汇报，等协调方/用户确认方向后再继续。不要在确认前开工重建。**

## 6. 可行性验证结论（7:50 前后完成；数字全部是本机实测，另注明的除外）

### 6.1 参考视频（我自己抽帧看的，帧在 `%TEMP%\voxel-game-verify\ref\`）
- 视频里有调试面板（t≈212 s、t≈308 s）：`Render` 面板含 Sun(pitch/yaw/intensity 30000/radiance/**angular radius 0.5 deg**)、Sky、Volumetrics、Materials、**"Accumulation and screenshot" → Reset accumulation**；另有 Stats、Entities(4)、Camera、**Sequencer**、Test 面板。Camera 面板：position (766.0, 1281.9, −1299.9) pitch 27.067° yaw 13.496° vfov 60°，"speed 150 /s，WASD move, Q/E down/up, Shift x8, right mouse button looks"。⇒ 参考作品是**带累积的路径追踪体素渲染器 + 自由飞行相机 + 相机序列器**，视频里没有玩家、物理、破坏；很可能不是实时 120 FPS 的画面（推断）。
- 世界尺寸：用全景帧的相机位姿 + vfov 反算，小岛近边两角相距 ≈2340 体素（方向与 yaw 吻合到 0.2°），即岛宽 ≈2350–2400 体素；地面高度 ≈150–220、土层厚 ≈220 体素（有尺度歧义）。
- 体素尺寸：砖墙是 Flemish bond，灰缝 1 体素，顺砖 ≈7–9 体素、丁砖 3–4、砖高 2–3（视频压缩后分不清 7×2 还是 9×3）；按英制砖 215×102.5×65 mm 折算 **体素 ≈ 2–3 cm，取 2.5 cm**。此时岛宽 ≈60 m、围墙内花园 ≈32–38 m。铁艺、玻璃窗棂、长椅板条都是 1 体素厚。
- 构成"这个效果"的要素：统一网格上的 2.5 cm 体素；每体素纯色 + 轻微随机色差（没有贴图）；草是高低不一的单体素柱，花、阔叶、灌木、攀援、树冠全是体积化的稀疏体素；物理正确的光照（带半影的太阳、天空光遮蔽、多次反弹、彩色玻璃透射、钢琴漆面/玻璃反射、体积雾、暖色太阳+冷色天光、曝光/色调映射）；有水池睡莲；有界的悬浮微缩景 + 天空云层。

### 6.2 实测（`node tools/feas/run.mjs`，headless Chrome 157，RTX 5080 via ANGLE D3D11，画布 2560×1440，结果 `%TEMP%\voxel-game-verify\feas\results.json` + 截图）
样本：16 m × 12.8 m × 16 m（640×512×640 体素 @2.5 cm）：砖墙+常春藤、密植花境、石板路、单体素草坪、绿篱、5 丛灌木、1 棵树。**比视频稀**（我估计视频的花境/树冠密 2–4 倍）。
- 生成 114 ms；LOD 降采样两级 146 ms；网格化 LOD0 172 ms（610.7 万面，≈3500 万面/秒，单线程）；上传 21 ms。
- 实心体素 924 万；32³ 区块 1054 个已分配 = 34.5 MB（1 字节/体素）；非空 8³ 砖 39,003 块（=20 MB）；非空 16³ 砖 6,535 块。
- 面数：LOD0 610.7 万（树 287 万、草 113 万、灌木 83 万、花 54 万、绿篱 48 万、地面 11 万、墙 7.6 万、铺地 7.6 万）；LOD1 86.7 万；LOD2 16.5 万。面数据 8 字节/面（可压到 4）。
- 计时方法：Chrome 的 `gl.finish()` 不等 GPU，rAF 间隔在不限帧时不可信（曾量出 12000 fps 的假数）；现在每个 pass 后 `readPixels` 1 像素做同步，和 `EXT_disjoint_timer_query_webgl2` 的结果相差 ≈0.25 ms，两者一致。
- **光栅（单位面 + 顶点拉取 + multiDraw）**：主 pass ≈0.57 ms/百万面（455 万面 2.60 ms；2316 万面 13.1 ms；3275 万面 18.5 ms）；阴影 pass ≈0.2–0.4 ms/百万面。逐面实例化（4 顶点 strip）比顶点拉取慢（611 万面 4.19 vs 3.45 ms）。16 m 样本本身 + 4 级联每帧全刷：8.1 ms。**64 m 花园（样本 4×4 平铺，LOD0 共 9770 万面）**：LOD 阈值 1 px：人眼视角 45.8 ms、斜穿视角 38.3 ms；2 px：24.8 / 15.4 ms；4 px：11.2 / 8.0 ms（4 px 时中景砖缝糊成噪点、远树发粗，肉眼可见是省出来的）。全是还没加任何后处理的数字。
- **光线步进（片元着色器里三级 DDA：体素 + 4³ 占用 + 16³ 占用，3D 纹理）**：64 m 花园，人眼视角：主光线 1.59 ms，+太阳阴影光线 2.37 ms，+4 条 AO 光线 4.33 ms；斜穿 1.67 / 2.14 / 4.27 ms；俯瞰 0.56 / 0.82 / 1.43 ms。16 m 样本：1.05 / 1.53 ms，花境特写 1.76 ms。和场景大小基本无关；最贵的像素是贴地平线穿过整个花园的天空光线（撞 256 步上限）。画面与光栅版逐像素同构（看过截图）。
- 显存（nvidia-smi 总量，基线 2099 MiB）：光栅资源（3 级面纹理 57 MB + 8192² 深度图集）后 +502 MiB；步进资源（210 MB 稠密 3D 纹理 + 占用）再 +206 MiB。渲染进程私有内存 174 → 381 MB。控制台 0 警告 0 错误。
- ANGLE 坑：`sampler2DShadow` 的查找放在循环里会报 X3595（哪怕用 textureLod）→ PCF 抽头要手写展开、不放在循环/分支里。`src/render/shaders/lighting.ts` 里的 SHADOW_FUNCS 还没编译过，接入时照此改。

### 6.3 物理（`node tools/scratch/rapier-fine.mjs`，12 m×12 m 院子：地面+3 m 墙+5 级台阶）
| 体素 | 体素数 | 建 collider | KCC 平地 | KCC 贴墙滑 | castShape | 400 箱同时落地最慢一步 | 1000 碎块最慢一步 |
|---|---|---|---|---|---|---|---|
| 10 cm | 3.8 万 | 5 ms | 0.18 ms | 0.73 ms | 0.06 ms | 3.2 ms | 5.2 ms |
| 5 cm | 21 万 | 15 ms | 0.64 ms | 8.1 ms | 0.39 ms | 4.4 ms | 7.6 ms |
| 2.5 cm | 116 万 | 84 ms | 2.9 ms | **23.7 ms** | 2.2 ms | 25.9 ms | 17.2 ms |
刚体静止后底面离体素表面 −0.7 mm（三种尺寸都贴合，不下沉）；活跃期平均每步 0.15 ms（400 箱）/1.25 ms（1000 碎块），与体素尺寸无关；`setVoxel` ≈0.25 µs/次（2514 次 0.6 ms）。墙能挡住胶囊（停在预期位置 ±2 cm）。自写上台阶在 15 cm 踏步上 45 tick 只上了 3/5 级，参数要按新尺度重调（未解决）。
⇒ 方案：物理仍在 Worker。**玩家**：Rapier KCC 对 10 cm 的"碰撞 LOD"（只含可碰撞材质：土、石、砖、木、铁、玻璃、树干；花草叶不参与；4³ 块里有任一可碰撞体素即实心）。**刚体**：对 2.5 cm 原分辨率 voxels，只在醒着的刚体附近按需建（单个 collider 用 setVoxel 流式增删，没有接缝；"在域外新增体素"的代价还没测）。编辑同步：主线程改体素 → 同帧 texSubImage3D 更新脏砖 → 把变更的可碰撞体素差量发给 Worker，setVoxel 应用（半径 1 m 的爆炸坑差量 ≈2.5 万体素 ≈6 ms）。永不使用 ball。备选：玩家改用自写的体素网格扫掠（2.5 cm 精确、微秒级），如果 10 cm 的误差在实际画面里看得出来再做。

### 6.4 决定（待协调方确认）
- **渲染 = 稀疏体素砖 + GPU 光线步进输出 G-buffer**，之后的延迟管线（天空、光照、雾、反射、TAA、泛光、ACES）沿用原设计。静态体素世界的太阳阴影用追踪光线（按太阳角半径抖动 + TAA 得到软半影）；4 级联 4096² CSM + PCF 只留给动态刚体/碎片（它们用光栅实例化画进同一个 G-buffer，步进 pass 写 gl_FragDepth）。光栅网格方案作废（`src/vox/faces.ts` 只留给刚体碎块/调试线框）。
- 体素 2.5 cm；首个场景建议 48–56 m 见方、高 16 m。按样本密度外推 64 m 见方：8³ 砖 ≈62 万块 ≈320 MB（CPU 和 GPU 各一份），视频密度下 ≈1 GB（推断）。
- 材质 = 每体素调色板索引（albedo/粗糙/金属/自发光）+ 按材质类别在着色器里程序化的微细节法线/粗糙度；烘焙纹理数组那套不用了。
- 真正要让步的：①静态世界的 CSM 字面实现（换成追踪阴影）；②视频那种路径追踪全局光照做不到实时 120 FPS，实时档用"追踪太阳 + 追踪天空遮蔽/AO + 一次近似反弹"，建议加"静止时累积收敛"的照片模式（同时就是压力测试）；③无限地形延后。

### 6.5 本轮新增文件
- `src/vox/volume.ts`（32³ 稀疏体素体，可复用）、`lod.ts`（保覆盖率的降采样、稠密拷贝、占用网格、砖统计）、`faces.ts`（单位面提取）、`gardenSample.ts`（样本生成器 + 花/叶团/枝干/砌体印章 + 调色板）、`traceGlsl.ts`（三级 DDA，GLSL ES 3.00）。tsc 通过。
- `tools/feas/index.html|main.ts|run.mjs|procmem.ps1`（基准页 + 驱动脚本，自带起停 Vite，端口 5199）。`tools/scratch/rapier-fine.mjs`（物理尺度实验）。

### 6.6 确认后的下一步（P1 纵切片）
稀疏砖的 GPU 结构（顶层网格 + 砖图集 + 占用位）→ 引擎帧里的步进 G-buffer pass（three WebGLRenderer + RawShaderMaterial）→ 追踪太阳阴影 + 天空 + 延迟光照 + ACES → 能走的相机 → 应用内帧时间读数，在真实 WebGL 1440p 下看到并量到。之后 P2 物理/编辑/爆炸，P3 完整光照与后处理+预设+UI，P4 场景内容，P5 基准/压力/收尾，最后才是无限地形。

## 7. P1 完成（协调方 7:53 确认方案后做的；做完即停，等下一条指令）

### 7.0 协调方 7:53 的决定（以此为准，覆盖 6.3/6.4 里不一致的地方）
- 2.5 cm 体素；稀疏砖 + GPU 光线步进输出 G-buffer + 延迟管线；首个场景 48–56 m 见方、高 16 m。
- 静态世界太阳阴影 = 追踪光线。4 级联 4096² CSM + 软 PCF 留给动态刚体/碎片。两套必须接上：世界的影子落在刚体上，刚体的影子落在世界上。
- 实时档 = 追踪太阳 + 追踪天空遮蔽 + 一次近似反弹。照片模式要做，排最后，与压力测试共用实现。无限地形延后。
- **玩家碰撞 = 主线程自写 2.5 cm 扫掠**（不走 10 cm 碰撞层；第一人称输入不许因为 Worker 多延迟）。Rapier 继续管刚体，以及玩家↔刚体（推开小物件、被大物件挡住、能站在箱子上），跨线程怎么做由我设计；实在处理不好可退回 10 cm 碰撞层，但要说明原因。
- 材质 = 每体素调色板 + 着色器里按材质类别生成微细节法线/粗糙度。
- 用户点名的后处理一项都不能悄悄去掉：GTAO、水面/湿地反射（含屏幕空间）、体积雾/光柱、泛光、TAA、ACES。追踪版可并存或为主；偏离要在报告里写明。
- 汇报要短（实测数字、2–3 张截图路径、运行方式和键位、计划变化）；交接记录每阶段增量更新；用量是硬约束。

### 7.1 代码现状（tsc 严格通过，`npm run build` 通过：23 模块，JS 587 kB）
- 已删：`src/config.ts`、`src/world/*`、`src/render/shaders/terrain.ts`、`src/render/materials/*`、`src/render/terrainBatch.ts`、`tools/scratch/materials`。
- 新/改：`src/vox/brickMap.ts`（top R32UI：每 8³ 砖一格，4 级 LOD 沿 z 叠放；0=空，高 8 位=2×2×2 个 4³ 子块占用，bit23=单一材质砖，否则低 23 位=图集索引+1；atlas R8UI 2048×2048×8n；coarse R8UI=32³ 块的切比雪夫距离场）、`src/vox/traceGlsl.ts`（`SPARSE_TRACE_GLSL` 的 `traceRay`，沿光线按 `t > lodDist·2^k` 换 LOD；稠密参考 `DENSE_TRACE_RAY_GLSL` 只在 `?dense=1` 用）、`src/vox/lod.ts`（`downsample`：≥4/8 实心保留，否则按 count/4 概率；混合格取"与按外露面加权的平均色最接近"的子材质）、`src/vox/volume.ts`（加 `columnAny/columnTop/columnBottom`）、`src/vox/gardenSample.ts`（`buildGardenTile`：density 1/2/4、leafFill、带 5 级 15 cm 踏步的 0.75 m 石台；`COLLIDABLE` 表）、`src/game/sampleWorld.ts`（3×3 块样本花园 48×16×48 m，`cloud` 参数造最坏情况）、`src/render/shaders/march.ts`（步进→G-buffer 或 `DIRECT` 内联着色；延迟光照；ACES 输出）、`src/render/voxelRenderer.ts`、`src/render/gpuTimer.ts`、`src/game/player.ts`、`src/game/input.ts`、`src/debug/overlay.ts`、`src/app.css`、`src/main.ts`（含 `window.__engine` 测试接口）、`tools/p1/run.mjs`。
- 保留未接线（P2/P3 用）：`src/settings.ts`、`src/ui/*`、`src/render/csm.ts`、`src/render/shaders/{sky,lighting}.ts`、`src/core/noise.ts`、`src/vox/faces.ts`。`tools/feas`、`tools/scratch`、`?dense=1` 路径留到 P5 清理。P1 代码没引用 Rapier（P2 接回）。
- 帧：march（RT0 RGBA8 反照率+粗糙度，RT1 RGBA16F 八面体法线+速度，RT2 RGBA8 太阳可见度/AO/材质，深度经 gl_FragDepth）→ light（延迟，解析天空）→ HDR RGBA16F → tonemap（曝光 0.75、ACES、sRGB、抖动）。追踪太阳阴影；每体素面 4 条 AO 光线（方向按体素哈希，面内一致，时间上稳定；可达 1.6 m）。眼睛落在不挡人的枝叶体素里时最多跳过 8 个体素再出图。
- 玩家：圆柱 r 0.3 m、高 1.7 m、眼高 1.6 m；可上 0.35 m、下 0.25 m；走 3.6、跑 6.5 m/s；重力 20，起跳 5.2 m/s。水平移动分子步（≤4 体素）+ 最深穿透优先的圆对柱推出；着地时跟随脚下最高可碰撞顶面并检查头顶净空；空中精确抛物线 + 扫掠落地/顶头。草、花、茎、散叶、藤、细枝不参与碰撞。

### 7.2 实测（headless Chrome，RTX 5080 经 ANGLE D3D11，画布 2560×1440；`%TEMP%\voxel-game-verify\p1\results.json`、`run.log`）
"连发"= 连续出帧、每帧后 1 像素 readPixels 同步，单位 ms/帧，含约 0.28 ms 同步开销；默认 = 阴影 + 4 条 AO + LOD 1 px。
- 引擎内读数（120 Hz 封顶，出生点）：120 FPS，1% 低 118–119；GPU 3.5–3.6 ms（步进 3.4–3.5，光照 0.04–0.10，输出 0.02–0.07）；CPU 0.12–0.18 ms。控制台 0 报错/警告。
- 加载 4.2–5.0 s，全在主线程（生成 1.0 s，LOD 1.4 s，建砖 0.6 s，上传 0.04 s，首次编译着色器 0.5–0.7 s）。显存：体素纹理 225 MB + 渲染目标 98 MB；CPU 体素体 302 MB。8348 万实心体素，35.6 万块图集砖。
- 密度 1（出生点/花境/树冠仰视/树冠外侧/沿路/俯瞰）：3.89 / 3.55 / 2.76 / 3.17 / 3.57 / 4.62；只算主光线 1.07–1.31；主光线+阴影 1.12–1.95。LOD 关：俯瞰 5.05；LOD 2 px：俯瞰 3.56。
- 密度 2（1.02 亿体素，321 MB，加载 6.8 s）：4.00 / 3.60 / 2.70 / 3.59 / 3.69 / 4.59。密度 4（1.36 亿，449 MB，加载 12.3 s）：3.98 / 3.40 / 3.19 / 3.35 / 3.70 / 4.50。⇒ 加密 2–4 倍对帧耗时的影响 ≤ 16 %。
- 稀疏树冠（密度 4、叶团填充率 0.12）：树冠仰视 4.76、外侧 4.79、俯瞰 5.99（主光线 1.72–1.88）。
- 人造最坏情况（14×6×9 m 的孤立单体素云）：1 % 填充穿过它看 9.30（主光线 3.64，+阴影 4.99），在里面 7.38；0.2 % 填充 8.39 / 6.20。maxSteps 384→768 无变化。大头是 4 条 AO 光线（"全开"减"主光线+阴影"：平常 1.6–2.7 ms，云里 4.3 ms）。
- 稀疏 vs 稠密（单块 16 m，LOD 关，步进 pass 的 GPU ms，稀疏/稠密）：主光线 花境 0.78/0.84、小路 0.75/0.96、树冠 0.68/0.85、树冠外侧 0.63/0.90、草地 0.71/0.96；+阴影 1.19/1.66、1.05/1.66、0.72/0.84、0.81/1.11、1.03/1.28；全开 2.97/3.32、2.86/3.21、1.98/1.83、1.84/2.01、2.53/2.62。⇒ 间接寻址不比稠密慢：主光线快 7–30 %，全开在 −11 %…+8 % 之间。显存 35.7 MB 对 254 MB。
- G-buffer（3 目标 + 深度 + 延迟光照）对比内联着色到单目标，交替 A/B 各 7 次取中位数：出生点 3.879 对 3.564，俯瞰 4.641 对 4.324 ⇒ **+0.32 ms（约 8 %）**。（早先一次非交替测量得出"在噪声内"，那个结论不对，以这个为准。）
- 玩家（dt 1/120 脚本）：走 3.6 m/s、跑 6.5 m/s；跳高 0.676 m（理论 0.676），滞空 0.525 s；上台阶 0.4→1.15 m 依次经过 0.4/0.55/0.7/0.85/1.0/1.15，0 个离地 tick，下台阶同；45° 撞墙：圆心停在离墙面 0.300 m 处并以 2.546 m/s 滑行 4.18 m；正对墙：间隙 0.300 m、速度 0；树篱同；0.75 m 石台走不上也跳不上；走下石台落到 0.4 m；花草不挡；随机乱走 4 万 tick / 2654 m，穿入体素数始终为 0。每次更新 0.016 ms（空地）/ 0.043 ms（贴墙滑）。
- 真实输入事件（Playwright 键鼠，走真实帧循环）：按 W 1 秒走 3.63 m；点击画布后 pointerLock 成立；鼠标移动 200/40 px → 偏航 −0.440、俯仰 −0.088 rad（与灵敏度 0.0022 一致）；空格起跳采样峰值 0.669 m；F 切换飞行。
- 闪烁（未做任何抗锯齿的输出；静止相机 8 个亚像素偏移下的亮度标准差，0–255；按体素投影大小分带）：LOD 关 —— 沿路 10.7（<1 px 带 11.3），草地 11.5（1–2 px 带 20.0，41 % 像素 >20），俯瞰 23.4（<1 px 带 24.5，53 % >20）。LOD 1 px：<1 px 带降到 9.3 / 9.5 / 17.3。LOD 2 px：整体 9.75 / 10.0 / 12.3，俯瞰 <1 px 带 11.1。行走时远带的"反转"量：LOD 关 2.01（8 倍超采样后 0.94）→ LOD 1 px 0.94（0.45）→ LOD 2 px 0.22（0.19）。LOD 交界抖动 0.25 无可测效果。

### 7.3 判断与计划变化
- 渲染方案成立：稀疏砖不慢、G-buffer 只多 0.32 ms、真实枝叶加密 2–4 倍几乎不涨。
- 余量：最重的正常视角（俯瞰）4.6 ms，120 FPS 下留给 P2/P3 所有 pass 约 3.7 ms，偏紧。**P3 要把 AO 改成每像素 1 条 + 时域累积（或半分辨率）**，把大头的 1.6–2.7 ms 压下来。孤立体素云（8–9 ms）超预算：P4 场景不要大体积的稀疏单体素；雨雪走粒子。
- 闪烁：原始画面在运动中闪得明显，主要来自极高边缘密度下的普通锯齿（硬阳光 + 逐面 AO 的单体素草叶），不只是亚像素体素。LOD 能压住远带，2 px 阈值把俯瞰噪声减半。判断：P3 的 TAA 对静态世界压得住（速度已在 G-buffer，重投影是精确的），条件是历史拒绝按深度/几何而不是紧的颜色夹取、LOD 保证体素 ≥1 px（约 15 m 外可用 2 px）、LOD 着色做预滤波（平均色、远处降对比）。兜底：远带自适应超采样（一条主光线每帧只要约 1.2 ms）。剩余风险在快速运动时枝叶边缘的遮挡显露，以及编辑/动态物体。
- 新增到 P3：LOD 预滤波着色；便宜的 AO。新增到 P4/流式：世界生成移到 Worker（现在阻塞主线程 4–5 s）。

### 7.4 P1 里的偏离/没做（都已在汇报里写明）
- 天空是简化的解析渐变 + 日面（完整 `sky.ts` 在 P3）；树冠底面偏暗（还没有反弹光/透射）。
- 三档预设和设置界面未接入（P3）；P1 只有最小的中文统计面板 + 帮助浮层。
- 眼睛钻进厚实心体内（只有飞行模式能做到）是黑屏。
- `npm run dev` 本身没有单独敲过；验证走的是 `tools/p1/run.mjs` 用 Vite `createServer` 起的同一个 dev 服务器（同一份配置和 index.html，端口 5199）。

### 7.5 运行与键位
- `npm install`、`npm run dev`；可加 `?res=2560x1440`（固定绘制缓冲）、`?tiles=1..3`、`?density=1|2|4`、`?leafFill=`、`?cloud=`、`?dense=1`。
- 点击画布锁定鼠标；WASD 走；空格跳（飞行时上升）；Shift 跑；F 行走/飞行；C 下降（飞行）；R 回出生点；`[` `]` 调太阳时间；1/2/3 开关阴影/AO/LOD；4 调试视图（关→步数→LOD）；F3 统计面板；H 帮助；Esc 释放鼠标。
- 验证：`node tools/p1/run.mjs [smoke input player mrt perf stress dense flicker]`（不带参数 = 全部，约 6 分钟；自起自停 Vite 5199 和 headless Chrome）。

### 7.6 下一步（等协调方指令）
P2：物理 Worker + 刚体（Rapier `voxels` 形状，永不用 ball）、玩家↔刚体（主线程扫掠 + Worker 刚体的跨线程方案）、笔刷挖/放与砖/LOD/碰撞同步（图集要留空位或做空闲表）、爆炸 API、方块 DDA 与 Rapier 射线、动态物体的 CSM 与追踪阴影互相接上。然后 P3、P4、P5，最后无限地形（见 6.6）。

## 8. P2（协调方 9:09 指令；A 组 10:00 完成并验证，B 组进行中）

### 8.0 协调方 9:09 的决定与本轮特殊约束
- P3：AO 降到每像素 1 条光线 + 时域累积，但 GTAO（半分辨率+模糊，极限档高采样）必须作为独立 pass 并存，并覆盖刚体；LOD 颜色预滤波 P3 做；世界生成最迟 P4 前移到 Worker；P4 不放大体积稀疏单体素、雨雪用粒子；极限档主可见性保持原生 2560×1440，只有 GTAO/体积雾/SSR 允许半分辨率，追踪 AO/反弹可降分辨率+时域累积；每加一个 pass 记账。
- 冻结版 `%TEMP%\voxel-game-verify\snap-p1\`、端口 4188 及其进程是用户的，不能动。我的端口：dev 5198（p2）/5199（p1），preview 4190。
- 功能验证 ≤1280×720 限帧 headless；1440p 测量只在轮末做一次，先记 `nvidia-smi` 基线。
- 完成后构建版放 `%TEMP%\voxel-game-verify\snap-p2\`（留给用户验收，不要删）。
- 停止规则：A 组验证完更新本记录；若过 10:45 则停下汇报，否则继续 B 组。

### 8.1 A 组代码现状（tsc 严格通过；`npm run build` 通过：29 模块，index 624 kB + worker 4.62 MB（Rapier wasm 内联））
- `src/vox/volume.ts`：LOD0 体素放在 SharedArrayBuffer（slab 分配，256 块/8 MB；`allocChunk/releaseChunk`，`sharedInit()`，`onSlab`）；`SharedVoxelReader` 供 Worker 直接读。`lod.ts`：`LOD_SEED_BASE=9000`、`downsampleCell`（与 `downsample` 逐位一致，已自检）。`raycast.ts`：`raycastVoxels`（体素 DDA，修过 0×Infinity=NaN 的轴对齐射线 bug）。
- `src/physics/protocol.ts|worker.ts|client.ts`：Rapier 0.21 在 Worker，固定 120 Hz（`Atomics.wait` 睡到下一步 + MessageChannel 让出），重力 14.7；一个稀疏 `voxels` 碰撞体，原生 2.5 cm，按 16³ 体素（0.4 m）的块在清醒刚体周围（包围半径+6 cm+速度×3 步）用 `setVoxel` 流式填充，生成时把刚体下方整列预先建好；块不回收（已知限制）；编辑以增删列表（`packVoxel`）下发，附近睡眠刚体显式唤醒；世界底板+四面墙；刚体中心陷进实心体素 8 步或 y<-0.25 就放回地表并计入 `rescues`；变换经 seqlock 写入共享块（cur+prev），主线程按步时间插值（落后时最多外推半步，停顿/暂停时停在最后一步）；槽位由主线程管（4096，满了回收最旧，代号 generation 防串）；启动时在世界上方 40 m 做一次暖机（否则首步 32 ms）。禁止 ball 碰撞体。
- `src/game/editor.ts`：`WorldEditor.sphere()` 主线程改体素（按块行写入）→ 各级 LOD 用 `downsampleCell` 重算 → 脏砖重分类（图集空闲槽复用，GPU 图集多留一层 6.5 万砖）→ `texSubImage3D` 同帧上传目录盒/砖/粗距离场；y<2 体素（5 cm）是不可挖的基岩；图集溢出则整体重建（`rebuildBricks`）。`brush.ts`：9 种材质（红砖/石板/木板为程序化图案）、半径档 5–80 cm。
- `src/render/shaders/body.ts` + `voxelRenderer.ts`：刚体=实例化立方体光栅化进同一个 G-buffer（深度 LessEqual 对步进深度），片元里按 2.5 cm 网格体素化上色（箱子图案：深色框+斜撑+两色木板，调色板 35/36/37），每片元一条追踪的世界阴影光线，输出速度；首帧预编译该着色器；`uploadBrick/uploadTop/uploadCoarse/endUploads`；光照 pass 加笔刷圆环（`uBrush`）和速度调试视图（`debug=4`）。
- `src/main.ts`：合并拾取（体素 DDA + Worker 里持续应答的准星刚体射线，取近者）；左键挖/右键放（按住每 90 ms 一笔），滚轮或 -/= 调半径，Q/E 换材质，B 生成 40 个箱子，Shift+B 1000 个，K 清除；放置避让：玩家圆柱（半径+1 体素）和每个刚体 OBB（外扩 0.75 体素）内的体素不填。`window.__engine` 新增：`pickVoxel/pickBody/pick/pickCrosshair/edit/editVoxels/queueEdits/editRun/editStats/rebuildBricks/lodCheck/spawnCrates/groundAt/brush/physics.{ready,stats,resetStats,pause,step,spawn,remove,clear,bodyState,census,castRay}`。
- `tools/p2/run.mjs`（阶段 smoke/edit/rays/velocity/bodies/input/snap/perf；默认 1280×720，`P2_RES=2560x1440` 可改）；`tools/p1/run.mjs` 支持 `P1_RES`。`tools/scratch/rapier-p2.mjs` 是设计实验。

### 8.2 A 组实测（headless Chrome 限帧 120 Hz，1280×720，RTX 5080；`%TEMP%\voxel-game-verify\p2\results.json`）
- 设计实验（Node）：`voxels` 形状稀疏存储，在已有范围之外 `setVoxel` 2 万个体素是微秒级（首个远处体素 0.003–0.33 ms，再加 1000 个 0.17–0.82 ms），RSS 不变；流式建 20.5 万体素 18 ms（0.09 µs/体素）；1000 箱 2.5 cm @60 Hz 最差步 17.5 ms、@120 Hz 最差 4.1 ms（总成本相同）→ 选 120 Hz；挖掉睡眠箱子下的体素 2 步内下落。
- 编辑：挖/放后紧接着渲染的那一帧就有变化（挖改 1.1 万像素、放改 1.6 万像素，同一帧内）；62 次随机编辑（32 万体素）后 3 级 LOD 与全量重算差异 0；增量砖更新与全量重建三个视角逐像素差异 0。
- 编辑耗时（主线程，含上传）：半径 15 cm 平均 0.30/最差 0.70 ms；30 cm 0.64/1.17；60 cm 2.0/3.1；80 cm 3.7/6.3。每帧一次编辑连续 36–60 帧：最长帧间隔 8.5 ms，>16.7 ms 的帧 0。
- 玩家：走进新挖的坑（脚从 0.40 降到 0.05 m=基岩面，重叠 0）、走上新放的 0.4 m 砖丘（脚到 0.80）、以自己为中心放 0.8 m 球（放了 10.4 万体素，重叠 0）。样例世界地面只有 40 cm 厚，所以坑最深 35 cm。
- 箱子压在被挖地面上：睡眠状态，挖后第 1 步下降 0.64 mm、第 2 步累计 2.30 mm，1.5 s 后落到坑底。
- 射线：体素 DDA（向下 t=1.250、法线 +Y；打墙 t=1.275、法线 +Z；朝天/超距为空）；Rapier 刚体射线（顶面 t=0.900、侧面 t=1.825、落空为空）；合并拾取（箱子上方→刚体，旁边→体素，墙后的箱子→体素，逐帧准星路径→刚体）。
- 1000 箱（10×10×10 堆，尺寸 20–35 cm 混合，落在草坪+露台台阶上）：约 5 s 全部静止，存活 1000、掉出 0、救回 0；物理步平均 1.76 ms、最差 7.49 ms（>8.33 ms 的步 0 个），Rapier 之外（读变换+建块）平均 0.27 ms；生成指令在 Worker 里一次性 77 ms（建 3139 块/104 万碰撞体素）；下落期间帧 120 FPS、1% 低 118、最长帧 8.47 ms、CPU 0.32 ms、GPU 1.49 ms（步进 0.94+刚体 0.29+光照 0.19+输出 0.07，720p）。
- 速度缓冲：相机前进时步进世界的速度、两帧间移动过的刚体的速度都与解析值一致（误差 <1/255 量化）。
- 真实输入：指针锁定成功；按住左键 450 ms=6 笔；E/滚轮改材质和半径；右键放；B=40 箱，K 清空。
- P1 回归 `player` 全过（数字与 P1 相同）。构建版 `snap-p2` 经 `vite preview`(4190) 打开：5 个请求全部本地，worker 块本地加载，Rapier 0.21.0 就绪 72 ms，箱子下落着地、编辑正常，控制台 0 报错。

### 8.3 A 组的取舍/已知限制
- 碰撞分辨率选原生 2.5 cm（没退到 5/10 cm）：平均 1.76 ms/步，远低于 8.33 ms 周期；视觉上无悬空/陷入。
- 放置与刚体重叠：跳过刚体盒内的体素（不推刚体、不埋刚体）。
- 刚体暂时不投影到世界上（B 组 11 / P3），也没有 AO；玩家与刚体还不交互（B 组 9）。
- 碰撞块只增不减：极端情况下（刚体走遍全图）碰撞体素约 1.5 亿，估 150–200 MB，未实测。
- 眼睛在厚实心体内全黑（P1 遗留）。

### 8.4 下一步
- B 组：爆炸 API、投掷物、玩家与刚体、调试线框+统计、刚体 CSM 阴影（能接则接）。
- 轮末：全部阶段回归一遍、重新 build 并覆盖 `snap-p2`、做唯一一次 1440p 测量（先记 `nvidia-smi`）、收尾（关自己的进程，不碰 4188）。

## 9. P2 B 组（10:39 状态；10:37 用户指示：用量将尽，P2 做完即停，不开始 P3）
- 范围已收缩：B 组只要求 爆炸 API / 投掷物 / 站箱子+被箱子挡住（推小物件可选）。CSM 刚体阴影、碰撞线框、GPU 粒子、世界生成进 Worker、统计面板额外项 = 推迟。
- 注意：收缩指示到达前，线框（F4）、统计行、刚体 CSM 阴影（键 5 开关，默认开）已经写完并各通过一次自动检查，代码留在工作区，没有回退；以后不要再为它们花用量，除非协调方要求。
- 代码状态：`tsc --noEmit` 通过（10:39）。B 组实现都在工作区：`src/physics/{protocol,worker,client,footprint}.ts`、`src/game/{player,obstacles,editor}.ts`、`src/debug/wire.ts`、`src/render/{voxelRenderer,csm}.ts`、`src/render/shaders/{body,march,wire}.ts`、`src/main.ts`、`tools/p2/run.mjs`（阶段 blast / throw / actor / wire / shadow）。
- 设计要点：爆炸 `beginBlast` 把球分成最多 4 片、每帧挖一片，最后一片时施冲量并生成碎片（标签 1，预算 1024，超出回收最旧；物理步 > 2.5 ms 时自动减少碎片数）；石头标签 2，预算 64，开 CCD；玩家↔刚体 = 主线程把刚体当障碍（顶面高出脚 5 cm 以上才挡）+ Worker 里的运动学代理盒、限力推动（400 N，约 36 kg 以上推不动）、玩家体重压在脚下刚体上。
- 已通过（10:30，720p 限帧）：blast 7/7（r=1 m：38480 体素清零，36 箱中 32 个被推开，60 碎片，最长帧 8.5 ms，物理最差步 6.7 ms；20 连爆：最长帧 8.5 ms，物理最差步 30 ms、平均 6.1 ms，物理变慢动作但帧率不掉）、throw 3/3、actor 5/5、shadow 2/2（阴影处亮度 81 对 193，阴影 pass 0.43 ms）。
- 剩余（按顺序）：① 全部阶段回归一次 + `tools/p1/run.mjs player`；② `npm run build`、覆盖 `%TEMP%\voxel-game-verify\snap-p2\`、跑 `snap` 阶段；③ 唯一一次 1440p `perf`（先记 `nvidia-smi`）；④ 确认没有自己的进程残留（5197/5198/5199/4190），不碰 4188；⑤ 报告（≤25 行）。
- 进度追加：
  - 10:50 ① 完成：P2 全阶段回归（smoke edit rays velocity bodies input blast throw actor wire shadow）全部通过；`tools/p1/run.mjs player` 不回退（步行 3.6 m/s、跳 0.676 m、台阶到 1.15 m、贴墙间隙 0.3 m、最大重叠 0）。1000 箱（含阴影 pass）：下落时 120 FPS、1% 低 118.6、GPU 2.06 ms（阴影 0.59）。
  - 注意：`edit` 阶段的"增量砖 = 全量重建"检查在整套回归里出现过一次 7–11 个像素、±1/255 的差异（单独重跑为 0；探针显示不重建也会出现，只影响编辑后的头一两次渲染，4 组画面选项下增量与重建逐像素相同）。原因未查明（怀疑驱动后台换着色器优化版本）。检查已改为每个视角渲染两次：第二次必须与重建完全一致，第一次允许 ±1。
  - 10:51 ② 完成：`npm run build` 通过；`dist` 已覆盖到 `%TEMP%\voxel-game-verify\snap-p2\`（5.3 MB）；`snap` 阶段 3/3（Worker `assets/worker-*.js` 本地加载，Rapier 0.21.0 就绪，5 个请求全部本地，控制台无报错）。
  - 10:52 ③ 完成：唯一一次 1440p 限帧测量（测前 `nvidia-smi` 4 %、20 W、3212 MiB，空闲）。出生点 120.0 FPS、1% 低 118.4、GPU 3.70 ms（步进 3.41）；1000 箱下落 120.0 FPS、1% 低 117.7、最长帧 8.58 ms、CPU 0.34 ms、GPU 4.13 ms（步进 3.16 + 刚体 0.31 + 刚体阴影 0.46 + 光照 0.17）；静止后 GPU 4.07 ms；期间 46 %、127 W。该次物理：全程平均 0.61 ms/步，最差一步 16.2 ms（1 次时间滑移），救援 0。没有做不限帧测量。
  - 10:52 ④ 完成：自己的端口（5197/5198/5199/4190）无监听，无残留 headless Chrome；4188（PID 39164，用户的 snap-p1）未动。
  - P2 到此结束，已按用户指示停下，没有开始 P3。
- 下一轮（P3，需协调方放行）待办提示：GTAO 半分辨率独立 pass（覆盖刚体）+ 追踪天空遮蔽 1 条光线/像素加时域累积；TAA（速度缓冲已有）；LOD 颜色预滤波；爆炸 GPU 粒子；世界生成进 Worker（最迟 P4 前）；设置界面与三档预设；CSM 图集目前 8192² 32 位深度 ≈ 256 MB 显存且每帧全清，可考虑 16 位深度或按级联降频刷新；碰撞块只增不减（可做回收或只建表面壳）；连续爆炸时物理落后于实时。

## 10. 无限地形（`?world=terrain[&seed=N]`，11:52 开始；花园模式必须保持不变）
- 方案：4 级 clipmap，每级 64×64 个区块列（区块=32³ 个该级体素，L0 列 0.8 m，L3 列 6.4 m），世界高 2048 体素（51.2 m）。x/z 用绝对世界体素坐标（可负），所有表按 `&63`/`&255` 环形寻址，不搬数据。L0 窗口 51.2 m 见方（带 CPU 体素，供碰撞/编辑/物理），L3 窗口 410 m ⇒ 可视半径约 198 m。
- GPU：top R32UI 256×480×256（各级沿 y 叠放，偏移 0/256/384/448），occ R8UI 64×120×64（每区块是否非空，代替 coarse 距离场），atlas 复用。着色器 `SPARSE_TRACE_GLSL` 里加 `#ifdef CLIPMAP` 分支：光线坐标相对 `uOrigin`（相机附近 256 的倍数，即浮动原点），按“点在相机为中心的第 L 级盒 `uClipR[L]` 内”选级，出盒升级；`uClipR` 每帧取 min(LOD 距离, 该级已加载半径)，所以没加载好的列永远不会被采样（不出洞、不读环形残留）。
- 生成：`src/vox/terrainGen.ts` 的 `genColumn(seed,L,i,k)` 在 Worker 池（`src/game/terrainWorker.ts`）里直接按该级分辨率生成一列并分好砖；主线程 `src/game/terrainWorld.ts` 管窗口、请求队列（近的优先）、图集槽位空闲表、按帧预算应用结果、卸载时回收砖和 L0 区块。
- 编辑只改 L0（离开约 20 m 看不到、约 25 m 卸载后丢失，不保留）。物理 Worker：读取器环形 + 碰撞块槽带绝对键（换列时清掉旧体素）、无围墙；编辑包坐标改为相对 `base`。刚体 f32 绝对坐标（几公里处量化 <0.5 mm，未做重定位）；离玩家 >21 m 的刚体由主线程移除。水是可站立的实心体素。
- 已做（12:04）：`src/vox/volume.ts` 加 wrap 模式（`col()/setColumn/clearColumn/allocatedChunks`，`SharedVoxelReader` 同步支持，tsc 通过，未运行验证）。
- 待做：terrainGen.ts、terrainWorker.ts、terrainWorld.ts、traceGlsl/march/body/voxelRenderer 的 CLIPMAP、editor/raycast/player 的 wrap、physics worker/protocol/client、main.ts 接入、`tools/terrain/run.mjs`、验证与报告。
- 注意：`src/ui/stats.ts`、`src/ui/hud.ts`、`tools/scratch/ui/perf.mjs` 的 12:04 改动和 5174 端口的 Vite（PID 35780）不是本任务做的（本任务只改过 volume.ts，没起过服务器），没有动它们。
- 12:35 里程碑：全部代码已写完，`node tools/terrain/run.mjs smoke` 全过（720p：地形加载、站立、走/跳/挖/放/12 箱、控制台干净、花园不变）。首次加载约 10 s；图集 63.5 万/65.5 万砖（偏满，已把土/岩分界对齐到砖边界来省砖，待复测）。剩：`travel`（2 km）、`perf`（TERRAIN_RES=2560x1440）、build、`tools/p1/run.mjs player`、snap-terrain + `snap`、报告。
