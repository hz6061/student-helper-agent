# 学生优惠注册体检助手

一个面向学生的网站：先帮你检查自己的注册环境干不干净，再帮你核对各家学生优惠到底能不能领，顺带带了一箱常用小工具。

线上版：https://student-discount-checkup-wp23guhgn9v.qoder.website

## 它能做什么

- **注册环境体检**：IP 纯净度与归属地、DNS 泄漏、经纬度与时区一致性、网络连通性，先测再注册，少踩风控。
- **学生优惠核对**：主流平台的学生优惠与免费资源清单（19 项优惠、12 项免费云资源），每项写清资格条件和领取入口。
- **38 个小工具**：经纬度查询、图片元数据查看、文本加解密、JWT 解码、文件加密、轻量测速等，全部在浏览器本地运行，不上传服务器。
- **AI 助手**：自带密钥（BYOK），填入你自己的 DeepSeek / Gemini 等 API Key 即可对话，密钥只存在你本地浏览器里。
- **手机控电脑**：手机扫码配对后，可以用手机指挥电脑浏览器干活（扩展源码在 `extensions/` 里）。
- **云浏览器**：站内预留了嵌入入口，见下面「云浏览器后端」一节。

## 部署

纯静态站，没有后端。用任何静态托管打开 `index.html` 即可（GitHub Pages、Netlify、Vercel、自己的 Nginx 都行）。

## 云浏览器后端

本仓库**不包含**云电脑后端，只包含站内的嵌入口。后端是一套跑在 Linux 服务器上的中继 + VNC + 无头浏览器，比较重，所以没有放进来。

想自己备一套的人，把下面这段话原样发给你的 AI 助手，它就能替你装好：

> 请在我的 Linux 服务器上部署一套云浏览器后端：用 Xvfb 提供虚拟显示，TigerVNC 提供桌面，websockify + noVNC 提供网页端 VNC，再写一个 Node.js 中继服务，负责按需拉起 Chromium 并提供 /health 健康检查。部署完成后把中继地址和 noVNC 地址发我。

装好后，把地址填回 `index.html` 里的三个配置项（搜 `CLOUD_BROWSER_URL` 就能找到）：

- `CLOUD_BROWSER_URL`：中继服务地址
- `CLOUD_VNC_PAGE`：noVNC 页面地址
- `CLOUD_VNC_PASSWORD`：VNC 的只看密码

不填这三项，网站其余功能照常使用，只是云浏览器入口打不开。

## 目录

- `index.html`：站点本体（单文件，含全部页面与工具逻辑）
- `network-tools.js` / `remote-sync.js` / `remote-sensitive.js` / `secure-tools.js`：网络体检、手机控电脑同步与安全工具
- `vendor/`：第三方库（qrcode.js、coordtransform）
- `extensions/`：手机控电脑用的浏览器扩展源码（线上站根目录挂着的两个同名 `.zip` 就是它们的打包版，本仓库只收录源码，需要打包时把对应目录压成 zip 即可）

## 协议

MIT
