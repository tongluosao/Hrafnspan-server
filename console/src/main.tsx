// React 的浏览器构建把导出挂在 default 上：`import { StrictMode } from 'react'` 会拿到 undefined 且不报错，整页空白。
// 不要套 HeroUI 的 Toast.Provider（内部是 UNSTABLE_ToastRegion，子节点须为 render 函数）；通知统一走 lib/notify.ts。
import React from 'react';
import { createRoot } from 'react-dom/client';
import ConsoleApp from './App';
import './styles.css';

const { StrictMode } = React;

const container = document.getElementById('root');
if (!container) throw new Error('index.html 缺少 #root 容器');

createRoot(container).render(
  <StrictMode>
    <ConsoleApp />
  </StrictMode>,
);
