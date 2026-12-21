/* Kiana-DSHphone —— DSH 设置页里的配对卡片。 */
// module id 必须与 bundle 行名一致，否则 DSH 会报 loaded without registering。
window.__ModuleLoader__.load({
  id: 'kiana-dshphone',
  factory: (require) => {
  var module = { exports: {} };
  var exports = module.exports;
  Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

  var React = require('react');
  var h = React.createElement;

  var SECTION = {
    name: 'settings.section',
    id: 'dshphone-pairing',
    order: 28,
    label: 'Kiana-DSHphone'
  };

  function apiUrl() {
    try {
      return new URL('kiana-dshphone/pair', document.baseURI || location.href).pathname;
    } catch (e) {
      return '/kiana-dshphone/pair';
    }
  }

  function copy(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text);
      }
    } catch (e) { /* 老浏览器走下面的兜底 */ }
    var area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try { document.execCommand('copy'); } catch (e2) { /* 忽略 */ }
    document.body.removeChild(area);
    return Promise.resolve();
  }

  function Row(props) {
    return h('div', { style: { marginBottom: 12 } },
      h('div', { style: { fontSize: 12, opacity: 0.66, marginBottom: 5 } }, props.label),
      h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 8,
          padding: '9px 10px', borderRadius: 10,
          background: 'rgba(127,127,127,.10)',
          fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
          fontSize: 13, wordBreak: 'break-all'
        }
      },
        h('span', { style: { flex: 1, userSelect: 'text' } }, props.value || '未检测到'),
        props.value ? h('button', {
          type: 'button',
          onClick: function () { copy(props.value); },
          style: {
            border: 0, borderRadius: 7, padding: '4px 9px', cursor: 'pointer',
            background: 'rgba(34,197,94,.16)', color: '#22C55E', fontSize: 12, flexShrink: 0
          }
        }, '复制') : null
      )
    );
  }

  function Panel() {
    var state = React.useState(null);
    var data = state[0];
    var setData = state[1];
    var errState = React.useState('');
    var error = errState[0];
    var setError = errState[1];
    var showState = React.useState(false);
    var showKey = showState[0];
    var setShowKey = showState[1];

    function load() {
      setError('');
      fetch(apiUrl(), { cache: 'no-store' })
        .then(function (resp) {
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          return resp.json();
        })
        .then(function (json) {
          if (!json || json.ok !== true) throw new Error((json && json.error && json.error.message) || '读取失败');
          setData(json);
        })
        .catch(function (e) {
          setError(String((e && e.message) || e));
        });
    }

    React.useEffect(load, []);

    if (error && !data) {
      return h('div', { style: { padding: 12, fontSize: 13, color: '#e11d48' } },
        '读取配对信息失败：' + error,
        h('button', {
          type: 'button', onClick: load,
          style: { marginLeft: 8, border: 0, background: 'none', color: '#22C55E', cursor: 'pointer' }
        }, '重试')
      );
    }

    if (!data) {
      return h('div', { style: { padding: 12, fontSize: 13, opacity: 0.7 } }, '正在读取 Kiana-DSHphone 配对信息…');
    }

    var qrSrc = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data.qrSvg || '');
    var fullKey = String(data.key || '');
    var maskedKey = fullKey.length > 12 ? fullKey.slice(0, 6) + '••••••••' + fullKey.slice(-6) : fullKey;

    return h('div', { style: { padding: 4, fontSize: 14 } },
      h('div', { style: { display: 'flex', gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' } },
        h('div', { style: { flex: '1 1 260px', minWidth: 240 } },
          h('div', { style: { fontWeight: 600, marginBottom: 10 } }, '手机扫这个码即可填入全部连接信息'),
          h(Row, { label: '电脑地址（同一 Wi-Fi）', value: data.lan ? data.lan + ':' + data.port : '' }),
          h(Row, { label: '内网穿透地址（EasyTier）', value: data.tunnel ? data.tunnel + ':' + data.port : '' }),
          h(Row, {
            label: '设备钥匙',
            value: showKey ? fullKey : maskedKey
          }),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 2 } },
            h('button', {
              type: 'button',
              onClick: function () { setShowKey(!showKey); },
              style: { border: 0, borderRadius: 7, padding: '5px 10px', cursor: 'pointer', background: 'rgba(127,127,127,.14)' }
            }, showKey ? '隐藏钥匙' : '显示钥匙'),
            h('button', {
              type: 'button',
              onClick: function () { copy(fullKey); },
              style: { border: 0, borderRadius: 7, padding: '5px 10px', cursor: 'pointer', background: 'rgba(34,197,94,.16)', color: '#22C55E' }
            }, '复制钥匙'),
            h('button', {
              type: 'button',
              onClick: load,
              style: { border: 0, borderRadius: 7, padding: '5px 10px', cursor: 'pointer', background: 'rgba(127,127,127,.14)' }
            }, '刷新')
          ),
          data.tunnel ? null : h('div', {
            style: { marginTop: 10, fontSize: 12, color: '#d97706', lineHeight: 1.6 }
          }, '没检测到 EasyTier 虚拟地址。外网使用前，在手机 App 设置页手动填一次穿透地址即可。')
        ),
        h('div', { style: { textAlign: 'center' } },
          h('img', {
            src: qrSrc,
            alt: 'Kiana-DSHphone 配对二维码',
            style: {
              width: 176, height: 176, display: 'block', borderRadius: 10,
              background: '#fff', padding: 6, boxSizing: 'border-box'
            }
          }),
          h('div', { style: { fontSize: 12, opacity: 0.62, marginTop: 6 } }, '相机或相册扫码均可')
        )
      ),
      h('div', {
        style: {
          marginTop: 14, padding: '9px 11px', borderRadius: 9,
          background: 'rgba(217,119,6,.12)', color: '#d97706', fontSize: 12, lineHeight: 1.7
        }
      }, '二维码和钥匙等同于电脑上 DSH 的控制权，只给自己手机扫，不要外发或公开截图。手动输入入口始终保留。')
    );
  }

  function apply(ctx) {
    if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') return;
    ctx.slots.inject('settings.section', function () {
      return ctx.slots.register(SECTION, function () { return h(Panel, {}); });
    });
  }

  exports.apply = apply;
  exports.inject = ['slots'];
  return module.exports;
  }
});
