'use strict'

/**
 * 统一资源仓保护白名单配置（唯一权威落点）
 * 修改经 PR 合并至 release 分支生效，禁止孤儿 GC 删除命中条目。
 */
const PROTECTED_ASSET_RULES = Object.freeze({
  prefixes: Object.freeze(['hot-engines/', 'llama-cpp/']),
  patterns: Object.freeze([/^llama-b\d+-bin-/, /^cudart-llama-bin-/]),
  exact: Object.freeze(['index.json', 'channels/release.json', 'index.html'])
})

/**
 * 判断相对资产键是否命中受保护白名单（区分大小写，基于完整相对键匹配）
 * @param {string} relativeName 相对 firefly-resources/ 前缀的键名
 * @returns {boolean}
 */
function isProtectedAsset(relativeName) {
  if (!relativeName || typeof relativeName !== 'string') return false
  if (PROTECTED_ASSET_RULES.exact.includes(relativeName)) return true
  if (PROTECTED_ASSET_RULES.prefixes.some(p => relativeName.startsWith(p))) return true
  if (PROTECTED_ASSET_RULES.patterns.some(re => re.test(relativeName))) return true
  return false
}

module.exports = {
  PROTECTED_ASSET_RULES,
  isProtectedAsset
}
