'use strict';

/**
 * 截取整个桌面，用于确认安装向导界面的语言。
 * 用法：electron scripts/screen-shot.js <输出路径>
 */

const { app, desktopCapturer, screen, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const outPath = process.argv[2] || path.join(__dirname, '..', '.shots', 'desktop.png');

app.whenReady().then(async () => {
  const displays = screen.getAllDisplays();
  console.log('显示器数量:', displays.length);

  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: {
      width: displays[0].size.width * 2,
      height: displays[0].size.height * 2
    }
  });

  if (!sources.length) {
    console.log('FAIL 无可用屏幕源');
    app.exit(1);
    return;
  }

  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 800,
    webPreferences: { offscreen: true }
  });

  await win.loadURL(
    'data:text/html;charset=utf-8,' +
    encodeURIComponent(
      `<body style="margin:0"><img id="s" src="${sources[0].thumbnail.toDataURL()}"></body>`
    )
  );

  const img = await win.webContents.executeJavaScript(
    `(() => { const i = document.getElementById('s'); return { w: i.naturalWidth, h: i.naturalHeight }; })()`
  );
  console.log('截图尺寸:', img.w + 'x' + img.h);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, sources[0].thumbnail.toPNG());
  console.log('已保存:', outPath);

  app.exit(0);
});
