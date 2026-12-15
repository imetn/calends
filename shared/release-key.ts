/**
 * Calends 官方发布清单的 Ed25519 公钥（SPKI PEM）。
 * 维护者运行 `node scripts/release-manifest.mjs keygen` 生成密钥对：
 * - 私钥写入 GitHub Actions Secret `RELEASE_SIGNING_KEY`
 * - 公钥填到此处并随版本发布，更新器以此校验 release-manifest.json.sig
 *
 * 为空时更新器默认拒绝安装未签名清单（fail-closed），避免静默降级为无验签。
 */
export const RELEASE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAnjCJKl++Tl6jKfSp/LWzwL1bJUTSmO4wIXFA5vztzjQ=
-----END PUBLIC KEY-----`;
