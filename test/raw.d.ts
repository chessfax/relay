// Vite's `?raw` import: a file's text, bundled into the test at build time (workerd has no file system).
declare module "*?raw" {
  const text: string;
  export default text;
}
