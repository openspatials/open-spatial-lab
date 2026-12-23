# Importer kit fixtures: where they come from

- `webp-texture.gltf` and `webp-texture.layer.json`: made for this kit with a short script (Pillow 10.4). One quad; a
  4 by 4 lossless WebP checker picture (50 bytes) and a 1 by 1 grey PNG (69 bytes), both inline as data: URIs. The file
  requires `EXT_texture_webp`; texture 0 names only the WebP image, texture 1 also names the PNG as its fallback.
  Licence: CC0 1.0 (public domain dedication); no outside material.
- `external-parts.gltf` and `external-parts.layer.json`: written by hand for this kit against the Khronos draft-2.1 text
  of 2026-12-08 (commit 8f63bfc). A room that places one linked chair twice and one embedded, empty table; a third file is
  placed by no node. `parts/chair.glb` does not exist: the check answers for it with `web/assets/worlds/Duck.glb`.
  Licence: CC0 1.0.
