declare module "*.css";

/* 번들 자산 URL import (with { type: "file" }) — 모델 리소스 self-hosting */
declare module "*.wasm" {
  const url: string;
  export default url;
}
declare module "*.data" {
  const url: string;
  export default url;
}
declare module "*.binarypb" {
  const url: string;
  export default url;
}
/* 런타임·로더 JS는 텍스트로 인라인해 blob URL로 제공한다 */
declare module "@mediapipe/face_mesh/face_mesh.js" {
  const text: string;
  export default text;
}
declare module "@mediapipe/face_mesh/face_mesh_solution_packed_assets_loader.js" {
  const text: string;
  export default text;
}
declare module "@mediapipe/face_mesh/face_mesh_solution_simd_wasm_bin.js" {
  const text: string;
  export default text;
}
declare module "@mediapipe/face_mesh/face_mesh_solution_wasm_bin.js" {
  const text: string;
  export default text;
}
