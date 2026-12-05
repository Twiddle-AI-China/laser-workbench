# 激光工作台

开源中文 GRBL 激光切割上位机。导入 DXF 后按图层制作加工轨迹，可用四点对位补偿实际装夹的平移、旋转和等比缩放。

- 按住方向键连续移动，松开停止，或切换到精确步进。需要目视找点时可启用按住出光。
- 支持 Windows x64 与 macOS Apple Silicon。两种发行件由对应平台上的 GitHub Actions 构建和运行测试。
- 「机器设置 → 导入 LightBurn」可读串口 GRBL 的 `.lbdev`、`.lbzip` 和 `.lbset`。固件备份 `.lbset` 仅预填工作台的 X/Y 行程和 PWM 上限，不推断软件原点或点动方向，也不写入主板。复核设置后再保存。

[需求与验收](docs/需求与验收.md) · [发行包](https://github.com/Twiddle-AI-China/laser-workbench/releases)

## 第一次使用

选择「模拟 GRBL」可离线演练。连接实际 GRBL 后先回机器零点并确认行程和轴方向。对于无回零开关的机型，可先把激光头移动到所选床面角，再设行程基准。软件边界以参考和控制器报告为准，机身限位、门禁和断电保护应在接机时验证。

用「打开 DXF」载入图纸。未标注单位的图纸按毫米预览，可手动切换。按实际加工顺序调整图层，在「四点对位」中校核实物标志点。先关光走边框确认位置。

## ONE A4 排版与打印切割

点击工作台中的「ONE A4 排版」。首次会读取「下载」目录的 `ONE-A4.html`，也可选择本机已有的模板。导入图片、调整图案后，可在左侧输入纸面坐标或切到「拖动面板」移动整块面板。几何轮廓、孔位和圆角直接使用模板的原始 DXF 精度。

打印稿与 DXF 使用同一组 A、B、C、D 定位点。以实际大小打印 PDF，再点「送入激光工作台」即可载入同位置的 DXF，并在「四点对位」中采点。A4 外框作为独立图层保留，送入工作台时默认关闭输出。

Apple Silicon 版使用 DMG 拖入「应用程序」。GitHub Actions 的临时签名版本首次打开时可能需要对该 App 单独确认。仅对来源确定的下载件操作。 [Apple 支持](https://support.apple.com/zh-cn/102445)

## 本地开发

工作台和 ONE A4 窗口共用 `src/ui/theme.css`。配色、标志与等宽字型来自 [Twiddle AI 官网](https://www.twiddle-ai.com/zh/)，品牌素材和 Space Mono 字体随应用安装，无需联网。[Space Mono 字体许可](src/ui/brand/SpaceMono-OFL.txt)

```sh
npm ci
npm run simulate
npm test
npm run test:desktop
npm run test:a4
```

Windows 使用 `npm run release:windows` 生成安装程序。Apple Silicon Mac 使用 `npm run release:mac` 生成 DMG 和 ZIP。

MIT 许可证。应用基于 Electron 和 Node SerialPort，使用 dxf-parser 读图及 fflate 读设备包。
