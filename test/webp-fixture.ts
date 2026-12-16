// Synthetic 7×5 stills from ImageMagick: xc:navy (lossy, then lossless)
// and xc:#12345680 (extended WebP with a separate alpha plane).
export const TINY_WEBP = Buffer.from(
  "UklGRjYAAABXRUJQVlA4ICoAAABwAQCdASoHAAUAAgA0JaACdAFAAAD++sQ//0JP/+Js//pNnwiowmkjsAA=",
  "base64",
);
export const LOSSLESS_WEBP = Buffer.from(
  "UklGRhwAAABXRUJQVlA4TA8AAAAvBgABAAcQUcD+ByKi/wEA",
  "base64",
);
export const ALPHA_WEBP = Buffer.from(
  "UklGRlYAAABXRUJQVlA4WAoAAAAQAAAABgAABAAAQUxQSAoAAAABB1DAiAhERP8DVlA4ICYAAACQAQCd" +
    "ASoHAAUAAgA0JYgCdLoAA5gA/vd+L8UApHDnfm+x7McAAA==",
  "base64",
);
