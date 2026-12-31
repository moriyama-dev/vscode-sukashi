// esbuild bundles .html files as text (see esbuild.mjs).
declare module '*.html' {
  const text: string;
  export default text;
}
