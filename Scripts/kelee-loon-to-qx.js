/**
 * @name Kelee Loon Plugin to Quantumult X Resource Converter
 * @description 将 hub.kelee.one 中的 loon://import?plugin=*.lpx 链接实时转换为 Quantumult X 资源解析导入链接
 * @prerequisite
 * 1. Quantumult X 需开启全局 MitM 并信任自签根证书（hostname = hub.kelee.one）
 * 2. 配置文件 [general] 中需配置有效的 resource_parser_url 以解析 .lpx 插件
 */

const LOG_PREFIX = "[hub-kelee-loon-to-qx]";
const CLIENT_GUARD_FLAG = "__loonToQXClientInstalled";

/**
 * 自包含转换器工厂：同时供 QX 响应体重写与注入页面的客户端脚本复用
 */
function createLoonToQXConverter() {
  const LOON_PREFIX = "loon://import?";
  const QX_ADD_RESOURCE_PREFIX = "quantumult-x:///add-resource?remote-resource=";

  function sanitizeTag(rawTag, fallbackName) {
    const clean = function (val) {
      if (typeof val !== "string") return "";
      return val
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/,/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    };
    return clean(rawTag) || clean(fallbackName) || "Kelee Plugin";
  }

  function decodeSafe(str) {
    try {
      return decodeURIComponent(str);
    } catch (_) {
      return str;
    }
  }

  function extractFileName(pluginPath) {
    const lastSlash = pluginPath.lastIndexOf("/");
    const base = lastSlash >= 0 ? pluginPath.slice(lastSlash + 1) : pluginPath;
    return decodeSafe(base.replace(/\.lpx$/i, ""));
  }

  /**
   * 将 loon://import?plugin=https://.../xxx.lpx 转换为 quantumult-x:///add-resource?...
   * 不符合格式时返回 null（天然幂等，已转换的链接会直接跳过）
   */
  function loonPluginToQXResource(input, preferredTag) {
    if (typeof input !== "string") return null;
    const trimmed = input.trim();
    if (trimmed.slice(0, LOON_PREFIX.length).toLowerCase() !== LOON_PREFIX) {
      return null;
    }

    const queryPart = trimmed.slice(LOON_PREFIX.length);
    const pairs = queryPart.split("&");
    let rawPlugin = "";
    let queryTag = "";

    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i];
      if (!pair) continue;
      const eqIdx = pair.indexOf("=");
      const key = (eqIdx >= 0 ? pair.slice(0, eqIdx) : pair).toLowerCase();
      const val = eqIdx >= 0 ? pair.slice(eqIdx + 1) : "";
      if (key === "plugin") {
        rawPlugin = val;
      } else if ((key === "name" || key === "title") && !queryTag) {
        queryTag = decodeSafe(val);
      }
    }

    if (!rawPlugin) return null;

    const pluginUrl = decodeSafe(rawPlugin.trim());
    const pluginPath = pluginUrl.split(/[?#]/)[0];

    if (!/^https?:\/\//i.test(pluginUrl) || !/\.lpx$/i.test(pluginPath)) {
      return null;
    }

    const fallbackName = extractFileName(pluginPath);
    const safeTag = sanitizeTag(preferredTag || queryTag, fallbackName);
    const remoteEntry =
      pluginUrl +
      ", tag=" +
      safeTag +
      ", update-interval=172800, opt-parser=true, enabled=true";

    const payload = JSON.stringify({
      rewrite_remote: [remoteEntry]
    });

    return QX_ADD_RESOURCE_PREFIX + encodeURIComponent(payload);
  }

  /**
   * 递归遍历 JSON 对象并转换其中所有 loon://import?plugin= 字段
   */
  function rewriteJsonData(node, inheritedTitle) {
    let count = 0;
    if (!node || typeof node !== "object") {
      return count;
    }

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        count += rewriteJsonData(node[i], inheritedTitle);
      }
      return count;
    }

    const currentTitle =
      (typeof node.name === "string" && node.name.trim()) ||
      (typeof node.title === "string" && node.title.trim()) ||
      inheritedTitle ||
      "";

    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = node[k];
      if (typeof v === "string") {
        const converted = loonPluginToQXResource(v, currentTitle);
        if (converted) {
          node[k] = converted;
          count += 1;
        }
      } else if (v && typeof v === "object") {
        count += rewriteJsonData(v, currentTitle);
      }
    }

    return count;
  }

  return {
    loonPluginToQXResource: loonPluginToQXResource,
    rewriteJsonData: rewriteJsonData
  };
}

/**
 * 构建注入到网页端执行的客户端脚本（Fetch Hook + DOM 监听 + 点击事件捕获）
 */
function buildClientScript() {
  return `
(function () {
  if (window.${CLIENT_GUARD_FLAG}) return;
  window.${CLIENT_GUARD_FLAG} = true;

  var converter = (${createLoonToQXConverter.toString()})();
  var GENERIC_BTN_TEXT = /^(安装|导入|添加|获取|下载|一键安装|点击安装|install|import|add|get|loon|qx|quantumult\\s*x)$/i;

  function resolveAnchorTag(anchor) {
    if (!anchor) return "";
    var attrTitle =
      anchor.getAttribute("data-name") ||
      anchor.getAttribute("data-title") ||
      anchor.getAttribute("title") ||
      anchor.getAttribute("aria-label") ||
      "";
    if (attrTitle && !GENERIC_BTN_TEXT.test(attrTitle.trim())) {
      return attrTitle.trim();
    }

    var ownText = (anchor.textContent || "").trim();
    if (ownText && ownText.length <= 60 && !GENERIC_BTN_TEXT.test(ownText)) {
      return ownText;
    }

    var card = anchor.closest
      ? anchor.closest("article, section, li, [class*='card'], [class*='item'], [class*='plugin']")
      : null;
    if (card) {
      var heading = card.querySelector("h1, h2, h3, h4, [class*='title'], [class*='name']");
      if (heading && heading.textContent) {
        var hText = heading.textContent.trim();
        if (hText && hText.length <= 60 && !GENERIC_BTN_TEXT.test(hText)) {
          return hText;
        }
      }
    }
    return "";
  }

  function convertAnchor(anchor) {
    if (!anchor || anchor.nodeType !== 1) return false;
    var rawHref = anchor.getAttribute("href");
    if (!rawHref) return false;

    var preferredTag = resolveAnchorTag(anchor);
    var converted = converter.loonPluginToQXResource(rawHref, preferredTag);
    if (!converted) return false;

    anchor.setAttribute("href", converted);
    anchor.setAttribute("data-qx-converted", "1");
    return true;
  }

  function scanAndConvertDom(root) {
    var scope = root && root.querySelectorAll ? root : document;
    if (scope.matches && scope.matches("a[href]")) {
      convertAnchor(scope);
    }
    var links = scope.querySelectorAll("a[href]");
    for (var i = 0; i < links.length; i++) {
      convertAnchor(links[i]);
    }
  }

  // 1. 劫持 window.fetch，兜底动态拉取的 JSON 数据
  if (typeof window.fetch === "function") {
    var nativeFetch = window.fetch;
    window.fetch = function (input, init) {
      return nativeFetch.apply(this, arguments).then(function (response) {
        try {
          var contentType = (response.headers && response.headers.get("content-type")) || "";
          var reqUrl = typeof input === "string" ? input : (input && input.url) || "";
          if (contentType.indexOf("application/json") !== -1 || /\\.json(?:[?#]|$)/i.test(reqUrl)) {
            return response
              .clone()
              .text()
              .then(function (text) {
                var parsed = JSON.parse(text);
                var count = converter.rewriteJsonData(parsed, "");
                if (count > 0) {
                  var headers = new Headers(response.headers);
                  headers.delete("content-length");
                  return new Response(JSON.stringify(parsed), {
                    status: response.status,
                    statusText: response.statusText,
                    headers: headers
                  });
                }
                return response;
              })
              .catch(function () {
                return response;
              });
          }
        } catch (_) {}
        return response;
      });
    };
  }

  // 2. 点击事件捕获阶段兜底（防止动态修改 href 或通过 JS 触发跳转）
  document.addEventListener(
    "click",
    function (event) {
      var target = event.target;
      var anchor = target && target.closest ? target.closest("a[href]") : null;
      if (!anchor) return;

      var href = anchor.getAttribute("href") || "";
      if (href.toLowerCase().indexOf("loon://import?") === 0) {
        if (convertAnchor(anchor)) {
          event.preventDefault();
          event.stopImmediatePropagation();
          window.location.href = anchor.getAttribute("href");
        }
      }
    },
    true
  );

  // 3. DOM 监听兜底（覆盖前端组件渲染及异步列表加载）
  function startDomObserver() {
    scanAndConvertDom(document);
    if (typeof MutationObserver !== "function" || !document.documentElement) return;

    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var mutation = mutations[i];
        if (mutation.type === "attributes" && mutation.attributeName === "href") {
          convertAnchor(mutation.target);
        } else if (mutation.type === "childList" && mutation.addedNodes) {
          for (var j = 0; j < mutation.addedNodes.length; j++) {
            var added = mutation.addedNodes[j];
            if (added && added.nodeType === 1) {
              scanAndConvertDom(added);
            }
          }
        }
      }
    });

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["href"]
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startDomObserver);
  } else {
    startDomObserver();
  }
})();
`;
}

function getHeaderValue(headers, name) {
  if (!headers) return "";
  const target = name.toLowerCase();
  const keys = Object.keys(headers);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === target) {
      return String(headers[keys[i]] || "");
    }
  }
  return "";
}

function deleteContentLength(headers) {
  if (!headers) return;
  delete headers["Content-Length"];
  delete headers["content-length"];
}

function injectScriptIntoHtml(html, inlineScript) {
  const scriptTag = `<script>${inlineScript}</script>`;
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${scriptTag}</body>`);
  }
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${scriptTag}</head>`);
  }
  return `${html}\n${scriptTag}`;
}

function main() {
  if (typeof $response === "undefined") {
    $done({});
    return;
  }

  const body = $response.body;
  const headers = Object.assign({}, $response.headers || {});

  if (typeof body !== "string" || !body.length) {
    $done({ body, headers });
    return;
  }

  try {
    const reqUrl = typeof $request !== "undefined" && $request.url ? $request.url : "";
    const contentType = getHeaderValue(headers, "content-type").toLowerCase();

    // 场景 A：JSON 接口响应（如 /list.json）
    if (contentType.indexOf("application/json") !== -1 || /\/list\.json(?:[?#]|$)/i.test(reqUrl)) {
      const converter = createLoonToQXConverter();
      const data = JSON.parse(body);
      const convertedCount = converter.rewriteJsonData(data, "");
      console.log(`${LOG_PREFIX} JSON converted ${convertedCount} link(s) from ${reqUrl}`);

      if (convertedCount > 0) {
        deleteContentLength(headers);
        $done({ body: JSON.stringify(data), headers });
        return;
      }
      $done({ body, headers });
      return;
    }

    // 场景 B：HTML 入口页面，注入客户端 Fetch + DOM 兜底脚本
    if (
      contentType.indexOf("text/html") !== -1 ||
      /^https?:\/\/[^/]+\/(?:index\.html)?(?:[?#].*)?$/i.test(reqUrl)
    ) {
      if (body.indexOf(CLIENT_GUARD_FLAG) !== -1) {
        $done({ body, headers });
        return;
      }

      const modifiedHtml = injectScriptIntoHtml(body, buildClientScript());
      deleteContentLength(headers);
      console.log(`${LOG_PREFIX} injected DOM/Fetch converter into ${reqUrl}`);
      $done({ body: modifiedHtml, headers });
      return;
    }

    $done({ body, headers });
  } catch (err) {
    console.log(`${LOG_PREFIX} error: ${err && err.message ? err.message : err}`);
    $done({ body, headers });
  }
}

main();
