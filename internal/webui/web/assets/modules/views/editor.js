/* editor.js —— 链接编辑器（新建 / 编辑弹窗）
 *
 * 这是全站最复杂的表单：链接有三种形态，各自需要完全不同的字段。
 * 组织方式是「外壳固定 + 按形态重建中段」，避免用一个巨型 DOM 靠显隐切换 ——
 * 后者很容易出现「切到快捷方式后，上一个形态的端口还留在提交数据里」这类脏数据问题。
 */

import { h, append, replace, clear, field, notify, switchBox, withBusy, modal, segmented, emptyState } from '../dom.js';
import { icon } from '../icons.js';
import { api, isTimeout } from '../api.js';
import { state, patch } from '../store.js';

const KIND_META = {
  local: { label: '本机端口', hint: '服务就运行在这台设备上，桌面图标直连本机端口' },
  proxy: { label: '端口映射', hint: '服务在别的设备或公网，由本机反向代理后上桌面' },
  shortcut: { label: '网址快捷方式', hint: '桌面图标经飞牛跳转入口 302 到该网址，不占本机端口' },
};

/**
 * 打开链接编辑器。
 * @param {object|null} existing 现有 Link（编辑模式），null 表示新建
 * @param {object} preset 新建时的预填值（例如从端口列表点进来）
 * @returns {Promise<object|null>} 保存后的视图对象，取消则返回 null
 */
export function openLinkEditor(existing = null, preset = {}) {
  const isEdit = !!(existing && existing.id);

  // 表单数据是一个普通对象：所有控件都直接读写它，
  // 提交时整体转成后端 DTO，不需要在 DOM 里回捞值。
  const model = {
    name: existing?.name || preset.name || '',
    desc: existing?.desc || '',
    kind: existing?.kind || preset.kind || 'local',
    app_name: existing?.app_name || '',
    scheme: existing?.scheme || preset.scheme || 'http',
    host: existing?.host || preset.host || '',
    port: existing?.port || preset.port || 0,
    path: existing?.path || preset.path || '/',
    wan_mode: existing?.wan_mode || 'relay',
    public_url: existing?.public_url || '',
    ui: existing?.ui || 'iframe',
    all_users: existing?.all_users ?? true,
    no_display: existing?.no_display ?? false,
    skip_tls_verify: existing?.skip_tls_verify ?? false,
    file_types: existing?.file_types || [],
    icon: { ...(existing?.icon || { source: '', ref: '', text: '', text_color: '#ffffff', bg_color: '#2563eb' }) },
    container: { ...(existing?.container || {}) },
    enabled: existing?.enabled ?? true,
  };
  if (!model.path) model.path = '/';

  return modal({
    title: isEdit ? `编辑「${existing.name}」` : '新建桌面应用',
    size: 'wide',
    body: (close) => {
      const root = h('div', { class: 'grid' });
      root.style.gap = '16px';

      // 「目标地址变了，图标要重查」的挂钩。
      //
      // 形态那一堆字段在图标卡片之前就建好了，只能靠这个可变引用回填 ——
      // 图标卡建好之前用户不可能去敲地址，所以默认空实现是安全的。
      let onTargetChange = () => {};
      // 「可见范围」要随外网模式联动（中继模式下被强制全员可见），
      // 与 onTargetChange 同样用可变引用回填：外网卡片先于展示卡片构建。
      let syncVisibility = () => {};

      /* ---------------------------------------------------- 基本信息 */
      const nameInput = h('input', {
        type: 'text', value: model.name, placeholder: '显示在飞牛桌面上的名称',
        oninput: (e) => { model.name = e.target.value; },
      });
      const descInput = h('input', {
        type: 'text', value: model.desc, placeholder: '可选，显示在应用详情里',
        oninput: (e) => { model.desc = e.target.value; },
      });

      append(root, h('div', { class: 'form-grid' }, [
        field('名称 *', nameInput),
        field('说明', descInput, isEdit ? `应用标识：${existing.app_name || existing.id}` : null),
      ]));

      /* -------------------------------------------------------- 类型 */
      const kindSeg = segmented(Object.entries(KIND_META).map(([value, meta]) => ({
        value,
        label: meta.label,
      })), model.kind, (value) => {
        model.kind = value;
        buildKindSection();
        // 换形态等于换地址（本机端口问回环、端口映射问后端、快捷方式问目标网址），
        // 自动图标必须跟着重查，否则会一直挂着上一个形态的结果。
        onTargetChange();
      });

      append(root, h('div', { class: 'field' }, [
        h('label', { text: '类型' }),
        kindSeg,
        h('span', { class: 'hint', text: KIND_META[model.kind].hint, id: 'kind-hint' }),
      ]));

      /* ------------------------------------------------ 形态相关字段 */
      const kindBox = h('div');
      append(root, kindBox);

      const buildKindSection = () => {
        clear(kindBox);
        const hint = root.querySelector('#kind-hint');
        if (hint) hint.textContent = KIND_META[model.kind].hint;

        if (model.kind === 'shortcut') {
          append(kindBox, h('div', { class: 'form-grid' }, [
            field('完整网址 *', h('input', {
              type: 'text', value: model.path, placeholder: 'https://example.com/',
              oninput: (e) => { model.path = e.target.value; onTargetChange(); },
            }), '不带 http:// 时会自动按 https 处理'),
            field('图标文件名类型', fileTypesInput(model), '可选，用于桌面「打开方式」的关联'),
          ]));
          append(kindBox, h('p', { class: 'muted mt-2', style: { fontSize: '.78rem' }, text:
            '桌面图标会先落到飞牛的一个跳转入口，由它立刻把你送到目标网址。' +
            '这是飞牛桌面入口的唯一可行形态：入口地址里的主机名永远是飞牛自己，' +
            '没法直接写别的主机；能跳到站外的只有这条 302 通路。' }));
          append(kindBox, h('p', { class: 'muted mt-2', style: { fontSize: '.78rem' }, text:
            '注意：外网经飞牛 Connect 访问时，跳转链路依赖飞牛的中继服务，' +
            '若中继异常可能打不开 —— 此时用浏览器直接访问目标网址即可。' }));
          return;
        }

        const portInput = h('input', {
          type: 'number', min: '1', max: '65535', value: model.port || '',
          placeholder: '例如 8080',
          oninput: (e) => { model.port = Number(e.target.value) || 0; onTargetChange(); },
        });
        const pathInput = h('input', {
          type: 'text', value: model.path, placeholder: '/',
          oninput: (e) => { model.path = e.target.value; onTargetChange(); },
        });

        const rows = [];

        if (model.kind === 'proxy') {
          rows.push(field('目标主机 *', h('input', {
            type: 'text', value: model.host,
            placeholder: '192.168.1.10 或 nas.example.com',
            oninput: (e) => { model.host = e.target.value; onTargetChange(); },
          }), '填已保存的远端主机名可自动走 SSH 隧道'));
        } else {
          rows.push(field('目标主机', h('input', {
            type: 'text', value: 'localhost', disabled: true,
          }), '本机端口形态固定指向本机回环地址'));
        }

        rows.push(field('端口 *', h('div', { class: 'row' }, [
          h('div', { class: 'grow' }, [portInput]),
          h('button', {
            class: 'btn sm accent nowrap', type: 'button',
            onclick: async (e) => {
              await withBusy(e.currentTarget, async () => {
                try {
                  const res = await api.tools.pickPort();
                  model.port = res.port;
                  portInput.value = String(res.port);
                  onTargetChange();
                  notify.ok(`已选空闲端口 ${res.port}`);
                } catch (err) {
                  notify.error(err.message);
                }
              });
            },
          }, ['自动选一个']),
          h('button', {
            class: 'btn sm accent nowrap', type: 'button',
            onclick: (e) => withBusy(e.currentTarget, () => openPortPicker((port) => {
              model.port = port;
              portInput.value = String(port);
              onTargetChange();
            })),
          }, ['从列表选择']),
        ])));

        rows.push(field('协议', segmented([
          { value: 'http', label: 'HTTP' },
          { value: 'https', label: 'HTTPS' },
        ], model.scheme, (v) => { model.scheme = v; onTargetChange(); })));

        rows.push(field('访问路径', pathInput));

        append(kindBox, h('div', { class: 'form-grid' }, rows));

        if (model.kind === 'proxy') {
          append(kindBox, h('div', { class: 'row mt-3' }, [
            h('label', { class: 'check' }, [
              checkbox(model.skip_tls_verify, (v) => { model.skip_tls_verify = v; onTargetChange(); }),
              h('span', { class: 'check-body' }, [
                h('span', { text: '忽略后端证书校验' }),
                h('span', { class: 'hint', text: '后端使用自签证书时开启' }),
              ]),
            ]),
          ]));
        }

        /* 外网访问：四段式 —— 飞牛 Connect / 仅内网 / fnOS 反代 / 自定义公网反代。 */
        const wanHint = h('span', { class: 'hint' });
        const publicInput = h('input', {
          type: 'text', value: model.public_url,
          placeholder: 'https://ha.example.com',
          oninput: (e) => { model.public_url = e.target.value; },
        });
        const publicField = h('div', { class: 'field' }, [
          h('label', { text: '公网反代地址' }),
          publicInput,
          wanHint,
        ]);
        const syncWan = () => {
          publicField.hidden = model.wan_mode !== 'public';
          switch (model.wan_mode) {
            case 'fn_proxy':
              wanHint.textContent =
                '通过 fnOS 统一网关挂载到 /app/<应用名>/，由本应用在子应用套接字上转发，' +
                '不占用单独端口，也不与系统路径冲突。需要目标应用支持子路径访问。';
              break;
            case 'public':
              wanHint.textContent =
                '外网打开图标时直接跳到这里（绕过飞牛中继）；内网继续走本机代理端口。';
              break;
            case 'intranet':
              wanHint.textContent =
                '入口仍声明协议 + 端口，仅内网可访问；放弃外网 FN Connect 中继，' +
                '以换取「可见范围」里的「仅管理员可见」真正生效。';
              break;
            default:
              wanHint.textContent =
                '保留既有形态：入口声明 protocol + port + url，由飞牛 Connect 中继或 fnOS 子域名反代处理。';
          }
        };
        const wanSeg = segmented([
          { value: 'relay', label: '飞牛 ID' },
          { value: 'intranet', label: '仅内网' },
          { value: 'fn_proxy', label: 'fnOS 反代' },
          { value: 'public', label: '自定义公网' },
        ], model.wan_mode, (v) => { model.wan_mode = v; syncWan(); syncVisibility(); });
        syncWan();
        append(kindBox, h('div', { class: 'card mt-3' }, [
          h('div', { class: 'card-head' }, [h('h2', { text: '外网访问' })]),
          h('div', { class: 'card-body' }, [
            h('div', { class: 'form-grid' }, [
              field('访问方式', wanSeg),
              publicField,
            ]),
            h('ul', { class: 'muted mt-2', style: { fontSize: '.78rem', paddingLeft: '1rem', lineHeight: 1.6 } }, [
              h('li', { text: '飞牛 ID：原样沿用，入口声明协议 + 端口。内网直连、外网经 FN Connect 中继。' }),
              h('li', { text: '仅内网：入口同样声明端口，但只在内网可用；关闭外网中继，让「仅管理员可见」生效。' }),
              h('li', { text: 'fnOS 反代：经 fnOS 统一网关挂到 /app/<应用名>/，不占单独端口、不与系统路径冲突；需目标应用支持子路径访问。' }),
              h('li', { text: '自定义公网：外网优先跳到你自己配的反代域名（如 https://ha.example.com），内网不受影响。' }),
            ]),
          ]),
        ]));

        /* 连通性测试 */
        const probeBox = h('div', { class: 'mt-3' });
        append(kindBox, h('div', { class: 'row mt-3' }, [
          h('button', {
            class: 'btn sm accent', type: 'button',
            onclick: (e) => withBusy(e.currentTarget, async () => {
              clear(probeBox);
              append(probeBox, h('span', { class: 'muted', text: '正在测试…' }));
              try {
                const target = model.kind === 'proxy'
                  ? buildURL(model)
                  : `http://127.0.0.1:${model.port}${model.path || '/'}`;
                const res = isEdit
                  ? await api.links.probe(existing.id, target)
                  : await api.tools.probe(target);
                clear(probeBox);
                append(probeBox, h('div', { class: 'row' }, [
                  h('span', { class: `tag ${res.ok ? 'ok' : 'danger'}` }, [
                    icon(res.ok ? 'check' : 'alert', 13),
                    res.ok ? '连通' : '不可达',
                  ]),
                  h('span', { class: 'muted', text: res.message || '' }),
                ]));
              } catch (err) {
                clear(probeBox);
                append(probeBox, h('div', { class: 'row' }, [
                  h('span', { class: 'tag danger' }, ['测试失败']),
                  h('span', { class: 'muted', text: err.message }),
                ]));
              }
            }),
          }, ['测试连通性']),
        ]));
        append(kindBox, probeBox);
      };

      buildKindSection();

      /* ---------------------------------------------------- 展示设置 */
      append(root, h('div', { class: 'card' }, [
        h('div', { class: 'card-head' }, [h('h2', { text: '桌面展示' })]),
        h('div', { class: 'card-body' }, [
          h('div', { class: 'form-grid' }, [
            field('打开方式', segmented([
              { value: 'iframe', label: '飞牛内弹窗' },
              { value: 'url', label: '新标签页' },
            ], model.ui, (v) => { model.ui = v; })),
            (() => {
              const visCheck = checkbox(model.all_users, (v) => { model.all_users = v; });
              const visHint = h('span', { class: 'hint' });
              const visWarn = h('span', { class: 'hint', style: { color: 'var(--warn)' } });
              const visField = field('可见范围', h('div', {
                style: { display: 'flex', flexDirection: 'column', gap: '6px' },
              }, [
                h('label', { class: 'check' }, [
                  visCheck,
                  h('span', { class: 'check-body' }, [
                    h('span', { text: '所有用户可见' }),
                    visHint,
                  ]),
                ]),
                visWarn,
              ]));
              // 中继（端口直连）模式下，后端 BuildUIEntry 会把 allUsers 强制为 true：
              // 界面必须如实反映——禁用开关、固定勾选，并说明原因与替代方案，
              // 避免用户以为「取消勾选」已生效（Issue #1）。
              // 仅内网 / fnOS 反代 / 自定义公网模式下，开关自由，遵守用户设置。
              syncVisibility = () => {
                const forced = model.kind !== 'shortcut' && model.wan_mode === 'relay';
                visCheck.disabled = forced;
                if (forced) {
                  model.all_users = true;
                  visCheck.checked = true;
                  visHint.textContent =
                    '飞牛 ID 模式下外网经 FN Connect 中继，仅管理员可见会被网关拒绝，故强制全员可见。';
                  visWarn.textContent =
                    '需要仅管理员可见：把上方「访问方式」改为「仅内网」或「fnOS 反代」。';
                } else {
                  visCheck.checked = model.all_users;
                  visHint.textContent = '关闭则仅管理员可见';
                  visWarn.textContent = '';
                }
              };
              syncVisibility();
              return visField;
            })(),
          ]),
          h('div', { class: 'row mt-3' }, [
            switchBox(model.enabled, (v) => { model.enabled = v; }, { title: '启用后立即注册到飞牛桌面' }),
            h('span', { text: '保存后立即注册到飞牛桌面' }),
          ]),
        ]),
      ]));

      /* -------------------------------------------------------- 图标 */
      const iconSection = buildIconSection(model);
      append(root, iconSection.node);
      onTargetChange = iconSection.retarget;

      return root;
    },

    footer: (close) => [
      isEdit ? h('button', {
        class: 'btn danger left', type: 'button',
        onclick: async () => {
          const { confirmDialog } = await import('../dom.js');
          const yes = await confirmDialog({
            title: '移除到桌面',
            message: `确定要删除「${existing.name}」吗？`,
            detail: '对应的桌面图标会被同时注销，代理监听也会停止。',
            danger: true,
            confirmText: '删除',
          });
          if (yes) close({ __delete: true });
        },
      }, ['删除']) : null,
      h('button', {
        class: 'btn', type: 'button', onclick: () => close(null),
      }, ['取消']),
      h('button', {
        class: 'btn primary', type: 'button',
        onclick: async (e) => {
          if (!model.name.trim()) {
            notify.warn('请填写名称');
            return;
          }
          if (model.kind !== 'shortcut' && (!model.port || model.port < 1 || model.port > 65535)) {
            notify.warn('请填写 1-65535 之间的端口');
            return;
          }
          if (model.kind === 'proxy' && !model.host.trim()) {
            notify.warn('端口映射形态必须填写目标主机');
            return;
          }
          if (model.kind !== 'shortcut' && model.wan_mode === 'public') {
            const url = model.public_url.trim();
            if (!url) {
              notify.warn('选择自定义公网反代时必须填写反代地址');
              return;
            }
            if (!/^https?:\/\//i.test(url)) {
              notify.warn('反代地址需以 http:// 或 https:// 开头');
              return;
            }
          }
          await withBusy(e.currentTarget, async () => {
            const payload = toPayload(model);
            try {
              const saved = isEdit
                ? await api.links.update(existing.id, payload)
                : await api.links.create(payload);
              notify.ok(isEdit ? '已保存，正在同步到桌面' : '已创建，正在注册到飞牛桌面');
              close(saved);
            } catch (err) {
              if (isTimeout(err)) {
                // 保存是受理型操作：超时只说明**没收到回执**，不说明没保存。
                // 直接报"失败"会让用户再填一遍表单，然后撞上"名称已存在"。
                // 回查一次列表，用真实数据判定这一条到底落没落库。
                const hit = await findSaved(model.name.trim(), isEdit ? existing.id : null);
                if (hit) {
                  notify.ok(isEdit ? '已保存（响应超时，已回查确认）' : '已创建（响应超时，已回查确认）');
                  close(hit);
                } else {
                  notify.error(`保存结果未知，请稍后刷新列表确认（${err.message}）`);
                }
              } else {
                notify.error(err.message);
              }
            }
          });
        },
      }, [isEdit ? '保存' : '创建']),
    ],
  });
}

/* --------------------------------------------------------------------- */

/**
 * 保存请求超时后，回查这条链接到底在不在库里。
 *
 * 编辑态按 id 找（唯一可靠）；新建态没有 id，退而按名称找——名称在
 * 保存前已做过唯一性校验，足以判定"这一条到底建没建出来"。
 */
async function findSaved(name, id) {
  try {
    const res = await api.links.list();
    const items = res.items || [];
    if (id) return items.find((v) => v.link.id === id) || null;
    return items.find((v) => v.link.name === name) || null;
  } catch {
    return null;
  }
}

function toPayload(model) {
  const path = model.kind === 'shortcut'
    ? model.path.trim()
    : (model.path.trim().startsWith('/') ? model.path.trim() : `/${model.path.trim() || ''}`);

  return {
    name: model.name.trim(),
    desc: model.desc.trim(),
    kind: model.kind,
    app_name: model.app_name.trim(),
    scheme: model.kind === 'shortcut' ? 'https' : model.scheme,
    host: model.kind === 'local' ? 'localhost' : model.host.trim(),
    port: model.kind === 'shortcut' ? 0 : Number(model.port) || 0,
    path: path || '/',
    wan_mode: model.kind === 'shortcut' ? '' : model.wan_mode,
    public_url: model.kind === 'shortcut' ? '' : model.public_url.trim(),
    ui: model.ui,
    all_users: model.all_users,
    no_display: model.no_display,
    skip_tls_verify: model.skip_tls_verify,
    file_types: model.file_types,
    icon: normalizeIcon(model.icon),
    container: model.container,
    enabled: model.enabled,
  };
}

function normalizeIcon(iconModel) {
  const out = { source: iconModel.source || '', ref: '', text: '', text_color: '', bg_color: '' };
  if (out.source === 'text') {
    out.text = (iconModel.text || '').trim();
    out.text_color = iconModel.text_color || '#ffffff';
    out.bg_color = iconModel.bg_color || '#2563eb';
  } else if (out.source === 'url' || out.source === 'upload') {
    out.ref = (iconModel.ref || '').trim();
  }
  return out;
}

function buildURL(model) {
  const scheme = model.scheme || 'http';
  const host = model.host || '127.0.0.1';
  const port = model.port ? `:${model.port}` : '';
  const path = model.path || '/';
  return `${scheme}://${host}${port}${path.startsWith('/') ? path : `/${path}`}`;
}

function buildIconSection(model) {
  const previewStyle = {
    width: '64px', height: '64px', borderRadius: '14px',
    objectFit: 'cover', border: '1px solid var(--border)', background: 'var(--bg-sunken)',
  };
  const preview = h('img', { src: iconPreviewSrc(model.icon), alt: '图标预览', style: previewStyle });
  const fields = h('div', { class: 'grow' });
  const previewRef = { node: preview };

  const refreshPreview = () => {
    if (model.icon.source === 'text') {
      const wrap = h('div', {
        style: {
          width: '64px', height: '64px', borderRadius: '14px',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: model.icon.bg_color || '#2563eb',
          color: model.icon.text_color || '#ffffff',
          fontWeight: '700', fontSize: '1.15rem', letterSpacing: '.02em',
          border: '1px solid var(--border)',
        },
        text: (model.icon.text || 'QL').slice(0, 4).toUpperCase(),
      });
      replace(previewRef.node.parentNode, [wrap, fields]);
      previewRef.node = wrap;
    } else {
      const img = h('img', { src: iconPreviewSrc(model.icon), alt: '图标预览', style: previewStyle });
      replace(previewRef.node.parentNode, [img, fields]);
      previewRef.node = img;
    }
  };

  /* ------------------------------------------------------ 「自动」档查找 */
  //
  // 这一档以前是**完全静默**的：图标框里永远画着内置默认图，用户既看不出
  // 「正在找」也分不清「找过了没找到」和「根本没去找」—— 得到的结论是
  // 「图标功能没反应」。下面这段就是把这条降级链摆到台面上：
  // 转圈 → 结果标签 + 一句说明（命中了哪个关键词 / 从哪个地址抓到的 /
  // 为什么没找到），外加一个「重新查找」按钮。
  const statusBox = h('div', { class: 'icon-status' });
  let autoToken = 0;
  let autoTimer = null;

  const setStatus = (nodes) => { clear(statusBox); append(statusBox, nodes); };

  const renderSearching = () => setStatus([
    h('span', { class: 'tag busy' }, [h('span', { class: 'spinner-sm' }), '正在查找图标…']),
  ]);

  const renderResult = (res) => {
    const ok = res.source && res.source !== 'default';
    setStatus([
      h('span', { class: `tag ${ok ? 'ok' : 'warn'}` }, [
        icon(ok ? 'check' : 'alert', 13),
        res.message || (ok ? '已找到图标' : '未找到图标'),
      ]),
      h('span', { class: 'muted icon-status-detail', text: res.detail || '' }),
      res.elapsed_ms != null
        ? h('span', { class: 'muted nowrap', text: `（用时 ${(res.elapsed_ms / 1000).toFixed(1)} 秒）` })
        : null,
    ].filter(Boolean));
  };

  const renderFailed = (err) => setStatus([
    h('span', { class: 'tag danger' }, ['查找失败']),
    h('span', { class: 'muted icon-status-detail', text: err.message }),
  ]);

  const lookupAuto = async () => {
    const token = ++autoToken;
    renderSearching();
    try {
      const res = await api.icons.resolve(toPayload(model));
      if (token !== autoToken) return; // 期间又改了地址，这次结果已经过期
      if (res.preview && previewRef.node && previewRef.node.tagName === 'IMG') {
        previewRef.node.src = res.preview;
      }
      renderResult(res);
    } catch (err) {
      if (token !== autoToken) return;
      renderFailed(err);
    }
  };

  // 目标地址一改就重新查找，但打字期间不能每敲一个键就发一次请求。
  // 防抖 + 令牌双重保险：前者省请求，后者保证迟到的结果不会覆盖新结果。
  const scheduleLookup = () => {
    if (model.icon.source) return;
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = setTimeout(lookupAuto, 700);
  };

  /* ------------------------------------------------------------ 重建 */
  // 当前在编的是哪一「档」。
  //
  // 它和 model.icon.source 不是一回事：「上传」与「图标库」最终都落到
  // source = upload —— 图片本来就躺在 icons/ 目录里，靠文件名引用。对后端
  // 来说「用户传了一张图」和「用户从图库里挑了一张」是同一件事，真正有区别
  // 的只是**用户是怎么拿到这个文件名的**，那纯粹是界面上的事。
  //
  // 所以这里刻意不新造一个后端不认识的 source：新造出来的值会一路穿过表单、
  // 落进链接定义，然后在解析链上被当成未知来源悄悄退回默认图标 ——
  // 而界面上看起来一切正常（这个项目已经在"看起来正常"上栽过几次）。
  let tab = model.icon.source || '';

  const rebuild = () => {
    clear(fields);
    const src = tab;

    if (src === 'text') {
      append(fields, h('div', { class: 'form-grid' }, [
        field('文字', h('input', {
          type: 'text', value: model.icon.text, maxlength: '4', placeholder: '最多 4 个字符',
          oninput: (e) => { model.icon.text = e.target.value; refreshPreview(); },
        }), '支持 A-Z、0-9 与 + - . _'),
        field('文字颜色', colorInput(model.icon.text_color, (v) => { model.icon.text_color = v; refreshPreview(); })),
        field('底色', colorInput(model.icon.bg_color, (v) => { model.icon.bg_color = v; refreshPreview(); })),
      ]));
    } else if (src === 'url') {
      append(fields, field('图标网址', h('input', {
        type: 'text', value: model.icon.ref, placeholder: 'https://example.com/logo.png',
        oninput: (e) => { model.icon.ref = e.target.value; refreshPreview(); },
      }), '支持 PNG / JPEG / SVG，会自动裁成方形并生成两档尺寸'));
    } else if (src === 'upload') {
      const fileInput = h('input', {
        type: 'file', accept: 'image/*',
        style: { padding: '6px' },
        onchange: async (e) => {
          const file = e.target.files && e.target.files[0];
          if (!file) return;
          try {
            const res = await api.icons.upload(file);
            model.icon.ref = res.name;
            notify.ok('图标已上传');
            refreshPreview();
          } catch (err) {
            notify.error(`上传失败：${err.message}`);
          }
        },
      });
      append(fields, h('div', { class: 'form-grid' }, [
        field('上传图片', fileInput, '建议 256×256 以上的正方形图片'),
        model.icon.ref ? field('已选文件', h('div', { class: 'mono truncate', text: model.icon.ref })) : null,
      ]));
    } else if (src === 'library') {
      append(fields, buildIconLibraryPicker(model, refreshPreview));
    } else {
      append(fields, h('div', { class: 'field' }, [
        h('div', { class: 'row', style: { gap: '8px', alignItems: 'center', flexWrap: 'wrap' } }, [
          h('button', {
            class: 'btn sm accent nowrap', type: 'button',
            onclick: () => lookupAuto(),
          }, [icon('refresh', 14), '重新查找']),
          statusBox,
        ]),
        h('span', { class: 'hint', text:
          '先按容器镜像名匹配官方图标；匹配不到时，再拿这条链接的地址去抓站点自己的 ' +
          'favicon（先看页面声明、再试根目录的 /favicon.ico）；两者都没有才用内置默认图标。' }),
      ]));
      // 一进这个档就查一次：用户切过来就是想看"能不能自动找到"。
      void lookupAuto();
    }
  };

  const seg = segmented([
    { value: '', label: '自动' },
    { value: 'text', label: '文字' },
    { value: 'url', label: '网址' },
    { value: 'upload', label: '上传' },
    { value: 'library', label: '图标库' },
  ], tab, (v) => {
    tab = v;
    // 「图标库」与「上传」共用 upload 这一档，理由见上面 tab 的注释。
    model.icon.source = v === 'library' ? 'upload' : v;
    // 离开「自动」档要把在途请求的令牌推进一格，否则它回来时
    // 会往已经换掉的界面里写状态。
    autoToken++;
    if (autoTimer) clearTimeout(autoTimer);
    rebuild();
    refreshPreview();
  });

  rebuild();

  return {
    node: h('div', { class: 'card' }, [
      h('div', { class: 'card-head' }, [
        h('h2', { text: '图标' }),
        h('div', { class: 'row' }, [seg]),
      ]),
      h('div', { class: 'card-body' }, [
        h('div', { class: 'row', style: { alignItems: 'flex-start', gap: '16px' } }, [preview, fields]),
      ]),
    ]),
    // 目标地址变了就得重查 —— 由外层的地址字段调用。
    retarget: scheduleLookup,
  };
}

function iconPreviewSrc(iconModel) {
  if (iconModel.source === 'url' && iconModel.ref) return iconModel.ref;
  if (iconModel.source === 'upload' && iconModel.ref) return api.icons.url(iconModel.ref);
  return api.icons.defaultURL(256);
}

/**
 * 「图标库」档：从已经上传过的图标里挑一枚当这条链接的图标。
 *
 * 为什么需要它：图标库此前只能往里传、不能从里选。想复用一枚传过的图标，
 * 用户唯一的办法是把那张图再从本机找出来重传一遍 —— 于是同一个图标在
 * icons/ 目录里堆成 miwifi.png / miwifi-1.png / miwifi-2.png 好几份，
 * 谁也说不清哪份是哪条链接在用的。
 *
 * 选中后写的是 model.icon.ref = 文件名，与「上传」档完全同构，因此列表
 * 缩略图（desktop.js）、桌面图标与打包这三条已有路径一行都不用改。
 */
function buildIconLibraryPicker(model, refreshPreview) {
  const grid = h('div', { class: 'icon-grid' });
  const status = h('span', { class: 'hint icon-library-status' });
  const body = h('div');

  // 选中态必须**看得见**。点一下之后只把文件名记进 model、界面上什么都不变，
  // 用户没法判断到底选上了没有（这正是本项目反复踩到的那类问题）。
  const syncSelected = () => {
    const chosen = model.icon.ref || '';
    let hit = false;
    for (const tile of grid.querySelectorAll('.icon-tile')) {
      const on = tile.dataset.name === chosen;
      tile.classList.toggle('selected', on);
      tile.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (on) hit = true;
    }
    status.textContent = hit
      ? `已选择「${chosen}」。`
      : '还没有选。不选也可以保存，那会回到「自动」按地址去匹配图标。';
    return hit;
  };

  const draw = (items) => {
    clear(grid);
    for (const item of items) {
      const tile = h('button', {
        class: 'icon-tile pick', type: 'button', title: item.name,
        dataset: { name: item.name },
        onclick: () => {
          model.icon.ref = item.name;
          syncSelected();
          refreshPreview();
        },
      }, [
        h('img', { src: item.url, alt: item.name, loading: 'lazy' }),
        h('span', { class: 'name', style: { display: 'block' }, text: item.name }),
      ]);
      append(grid, tile);
    }
    syncSelected();
  };

  const renderFromState = () => {
    const items = state.icons || [];
    if (!items.length) {
      replace(body, emptyState(
        '图标库里还没有图标',
        '切到「上传」档传一张，或者去左侧「图标库」页批量上传，之后就能在这里直接选。',
        icon('image', 36),
      ));
      syncSelected();
      return;
    }
    replace(body, grid);
    draw(items);
  };

  // 先给一句「正在读取」：图标库大概率已经由「图标库」页拉过一次，但用户
  // 完全可能一进面板就直接点「新建」—— 那时 state.icons 还是空的，不拉一次
  // 就会把"还没读过"画成"库里没有图标"。
  if ((state.icons || []).length) {
    renderFromState();
  } else {
    append(body, h('p', { class: 'hint', text: '正在读取图标库…' }));
    api.icons.list().then((res) => {
      // 写回全局 state：图标库页与这里是同一份数据，各存一份必然分叉
      //（在编辑器里传了新图标，切回图标库页却看不到）。
      patch({ icons: res.items || [] });
    }).catch((err) => {
      replace(body, h('p', { class: 'hint', text: `读取图标库失败：${err.message}` }));
    }).then(renderFromState);
  }

  return h('div', { class: 'field' }, [body, status]);
}

function fileTypesInput(model) {
  const input = h('input', {
    type: 'text',
    value: (model.file_types || []).join(', '),
    placeholder: '例如 pdf, docx（可留空）',
    oninput: (e) => {
      model.file_types = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
    },
  });
  return input;
}

/* ------------------------------------------------------------- 小控件 */

function checkbox(checked, onChange) {
  return h('input', {
    type: 'checkbox', checked: !!checked,
    onchange: (e) => onChange(e.target.checked),
  });
}

function colorInput(value, onChange) {
  return h('div', { class: 'row' }, [
    h('input', {
      type: 'color', value: value || '#2563eb',
      style: { width: '42px', height: '34px', padding: '2px', cursor: 'pointer' },
      oninput: (e) => onChange(e.target.value),
    }),
    h('input', {
      type: 'text', value: value || '#2563eb',
      oninput: (e) => onChange(e.target.value),
    }),
  ]);
}

/* ------------------------------------------------------- 端口选择器 */

/** 打开一个可搜索的本机端口列表，选中后回调端口号 */
export async function openPortPicker(onPick) {
  let ports = state.discovery.ports || [];
  const listBox = h('div', { class: 'grid', style: { gridTemplateColumns: 'repeat(auto-fill,minmax(210px,1fr))' } });
  const keyword = h('input', { type: 'search', placeholder: '按端口、进程、容器名筛选…' });

  const draw = () => {
    const q = keyword.value.trim().toLowerCase();
    clear(listBox);
    const items = ports.filter((p) => {
      if (!q) return true;
      return [String(p.port), p.process, p.container?.name, p.container?.image, p.address]
        .filter(Boolean).join(' ').toLowerCase().includes(q);
    });
    if (!items.length) {
      append(listBox, h('p', { class: 'muted', text: '没有匹配的端口。可在「服务发现」页点「重新扫描」。' }));
      return;
    }
    for (const p of items) {
      append(listBox, h('button', {
        class: 'btn', type: 'button',
        style: { justifyContent: 'flex-start', textAlign: 'left', padding: '9px 12px' },
        onclick: () => {
          onPick?.(p.port);
          current.close();
        },
      }, [
        h('span', { class: 'mono', style: { fontWeight: '600' }, text: `:${p.port}` }),
        h('span', { class: 'truncate', text: p.container?.name || p.process || p.address || '' }),
      ]));
    }
  };

  const current = modal({
    title: '选择本机端口',
    body: h('div', {}, [
      h('div', { class: 'search mb-3' }, [icon('search', 14), keyword]),
      listBox,
    ]),
    footer: (close) => [h('button', { class: 'btn', type: 'button', onclick: () => close(null) }, ['关闭'])],
  });

  keyword.addEventListener('input', draw);

  if (!ports.length) {
    try {
      const res = await api.discovery.ports(false);
      ports = res.items || [];
      state.discovery.ports = ports;
      state.discovery.docker = !!res.docker;
    } catch (err) {
      notify.error(`读取端口列表失败：${err.message}`);
    }
  }
  draw();
  return current;
}
