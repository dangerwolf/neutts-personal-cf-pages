# 我的声音 — NeuTTS 个人语音克隆（Cloudflare Pages 版）

在浏览器本地克隆自己的声音并合成中文/英文语音。录音、文本、克隆结果都不上传：
推理全部在访客设备上用 WebAssembly 完成，Cloudflare 只托管静态页面。

## 部署（GitHub → Cloudflare Pages）

1. 把本目录推到一个 GitHub 仓库（公开或私有都可以；个人使用建议私有仓库，
   但注意 Pages 站点本身默认公开可访问，网址不要外传，或在 Cloudflare 里给它加 Access）。
2. Cloudflare 面板 → **Workers & Pages** → **Create application** → **Pages** →
   **Connect to Git**，选这个仓库。
3. 构建设置：Framework preset 选 **None**，Build command 留空（或填 `exit 0`），
   Build output directory 填 `/`（仓库根目录）。
4. Save and Deploy。之后每次 push 到生产分支会自动重新部署。

不需要构建步骤、不需要服务器、不需要绑卡。仓库里最大的文件是
`vendor/neutts/neutts-web.wasm`（约 6 MB），在 Pages 单文件 25 MiB 上限内。

## 模型文件从哪来

模型权重（backbone 约 54 MB、decoder 约 24 MB、克隆编码器约 49 MB、中文拼音数据约 5 MB）
超过 Pages 单文件上限，所以不进仓库：页面首次使用时从 Hugging Face 拉取
（地址在 `config.js` 的 `MODEL_BASE`，可改成自己的镜像），并用 Cache Storage
缓存在浏览器里，之后打开不再下载。页面不携带任何 token。

官方模型仓库是 gated 的；这里用的是社区的浏览器用副本
（`brevitech/neutts-mini-1-web`，文件与官方一致）。如果它哪天消失，
把 `MODEL_BASE` 换成你自己的镜像即可，文件名保持不变。

## 使用

1. 选语言，照着页面上的句子录 5–8 秒（或上传音频），确认转写文本逐字一致。
2. 点「生成克隆声音」。克隆结果保存在本浏览器的 IndexedDB，下次打开直接可用；
   也可以导出 `.mtv` 声音文件备份、换设备导入（导入时要填它的转写文本）。
3. 输入文本合成，边合成边播放，可下载 WAV。长文本自动分段（中文每段约 50 字）。

## 说明与限制

- 引擎是社区把官方 C++ 运行时编译成的 WASM（单线程），来源与授权见
  `vendor/neutts/LICENSES.txt`；模型受 NeuTTS Open License 1.1 约束：
  个人使用免费，商业使用需年营收低于 100 万美元。只克隆本人或已获许可的声音，
  分享合成音频时请说明是 AI 生成。
- 合成速度取决于设备：单线程 WASM 大致是实时上下的量级，长文本请耐心等分段生成。
- 录音需要 HTTPS（Pages 域名自带）或 localhost；微信等内置浏览器可能拦麦克风和
  缓存，请用系统浏览器打开。
- 清除浏览器站点数据会删掉缓存的模型和保存的克隆声音（导出的 `.mtv` 不受影响）。
