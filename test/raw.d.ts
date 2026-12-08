// Vite 的 ?raw 导入：把文件原文当字符串打进 bundle（在 workerd 里没有 fs，只能这样读配置）。
declare module '*?raw' {
  const content: string;
  export default content;
}
