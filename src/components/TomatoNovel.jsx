import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Search, Flame, ExternalLink, X, RefreshCw, AlertCircle, Database, Folder, ChevronRight, Square, CheckSquare, Download } from './icons';
import './TomatoNovel.css';

const api = (method, apiPath, body = null) =>
  window.electronAPI.tomatoFetch({ method, apiPath, body });

const QUEUE_KEY = 'hgTomatoQueue';

const fmtCount = (n) => {
  if (n == null) return '-';
  if (n >= 10000) return (n / 10000).toFixed(1) + '万';
  return String(n);
};

const fmtSize = (n) => {
  if (n == null) return '';
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
};

const fmtTime = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const loadQueue = () => {
  try {
    const q = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
    return Array.isArray(q) ? q.filter((x) => x && x.book_id) : [];
  } catch (_) {
    return [];
  }
};

export default function TomatoNovel() {
  const [engine, setEngine] = useState('checking'); // checking | starting | ready | error
  const [engineInfo, setEngineInfo] = useState(null);
  const [engineError, setEngineError] = useState('');

  const [tab, setTab] = useState('search'); // search | library

  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState(null);
  const [searchError, setSearchError] = useState('');

  const [checked, setChecked] = useState({}); // book_id -> {book_id, title}
  const [queue, setQueue] = useState(loadQueue);
  const queueRef = useRef(queue);
  const pumpingRef = useRef(false);

  const [cfg, setCfg] = useState(null); // {novel_format, ask_format_after_download}

  const [selected, setSelected] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');

  const [jobs, setJobs] = useState([]);
  const [downloadMsg, setDownloadMsg] = useState('');
  const submittedChoices = useRef(new Set());

  const [lib, setLib] = useState(null);
  const [libPath, setLibPath] = useState('');
  const [libFilter, setLibFilter] = useState('');

  const baseUrl = engineInfo?.baseUrl || '';

  const setQueueBoth = useCallback((q) => {
    queueRef.current = q;
    localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
    setQueue(q);
  }, []);

  const startEngine = useCallback(async () => {
    setEngine('starting');
    setEngineError('');
    const r = await window.electronAPI.tomatoStart();
    if (r.success) {
      const s = await window.electronAPI.tomatoStatus();
      setEngineInfo(s);
      setEngine('ready');
    } else {
      setEngineError(r.error || '启动失败');
      setEngine('error');
    }
  }, []);

  useEffect(() => {
    (async () => {
      const s = await window.electronAPI.tomatoStatus();
      if (s.running) {
        setEngineInfo(s);
        setEngine('ready');
      } else {
        await startEngine();
      }
    })();
  }, [startEngine]);

  useEffect(() => {
    if (engine !== 'ready') return;
    (async () => {
      const r = await api('GET', '/api/config');
      if (r.ok && r.json) setCfg(r.json);
    })();
  }, [engine]);

  const refreshJobs = useCallback(async () => {
    const r = await api('GET', '/api/jobs?all=true');
    return r.ok && r.json ? (r.json.items || []) : [];
  }, []);

  // 采集队列泵：sidecar 同时只允许 1 个任务，无活跃任务时依次提交队首
  const pumpQueue = useCallback(async (items) => {
    if (pumpingRef.current) return;
    const q = queueRef.current;
    if (!q.length) return;
    if (items.some((j) => j.state === 'queued' || j.state === 'running')) return;
    pumpingRef.current = true;
    try {
      const next = q[0];
      const r = await api('POST', '/api/jobs', { book_id: next.book_id });
      if (r.ok) {
        setQueueBoth(queueRef.current.slice(1));
      } else if (r.status !== 429) {
        setQueueBoth(queueRef.current.slice(1));
        setDownloadMsg(`《${next.title || next.book_id}》提交失败: ${r.json?.error || r.error || `HTTP ${r.status}`}`);
      }
    } finally {
      pumpingRef.current = false;
    }
  }, [setQueueBoth]);

  useEffect(() => {
    if (engine !== 'ready') return undefined;
    let dead = false;
    const tick = async () => {
      const items = await refreshJobs();
      if (!dead) pumpQueue(items);
    };
    tick();
    const t = setInterval(tick, 1500);
    return () => { dead = true; clearInterval(t); };
  }, [engine, refreshJobs, pumpQueue]);

  const doSearch = async () => {
    const kw = query.trim();
    if (!kw || searching) return;
    setSearching(true);
    setSearchError('');
    setResults(null);
    const r = await api('GET', '/api/search?q=' + encodeURIComponent(kw));
    setSearching(false);
    if (!r.ok) {
      setSearchError(r.json?.error || r.error || `搜索失败 (HTTP ${r.status})`);
      return;
    }
    setResults(r.json?.items || []);
  };

  const openBook = async (bookId) => {
    setSelected(bookId);
    setPreview(null);
    setPreviewError('');
    setPreviewLoading(true);
    const r = await api('GET', '/api/preview/' + encodeURIComponent(bookId));
    setPreviewLoading(false);
    if (!r.ok) {
      setPreviewError(r.json?.error || r.error || `获取详情失败 (HTTP ${r.status})`);
      return;
    }
    setPreview(r.json);
  };

  const addToQueue = (books) => {
    const known = new Set(queueRef.current.map((x) => x.book_id));
    const add = books.filter((b) => b.book_id && !known.has(b.book_id));
    if (!add.length) {
      setDownloadMsg('所选书籍均已在队列中');
      return;
    }
    setQueueBoth([...queueRef.current, ...add]);
    refreshJobs();
  };

  const removeFromQueue = (bookId) => setQueueBoth(queueRef.current.filter((x) => x.book_id !== bookId));

  const batchDownload = () => {
    const books = Object.values(checked);
    if (!books.length) return;
    addToQueue(books);
    setChecked({});
    setDownloadMsg(`已加入采集队列 ${books.length} 本，当前任务完成后自动依次下载`);
  };

  const startDownload = async () => {
    if (!selected) return;
    setDownloadMsg('');
    const r = await api('POST', '/api/jobs', { book_id: selected });
    if (r.ok) {
      setDownloadMsg('已加入下载队列');
      refreshJobs();
    } else if (r.status === 429) {
      const title = preview?.book_name || selected;
      addToQueue([{ book_id: selected, title }]);
      setDownloadMsg('已有任务在下载，本书已排入采集队列');
    } else {
      setDownloadMsg(r.json?.error || r.error || `创建任务失败 (HTTP ${r.status})`);
    }
  };

  const patchCfg = async (patch) => {
    const r = await api('POST', '/api/config', patch);
    if (r.ok) setCfg((c) => ({ ...c, ...patch }));
  };

  const submitChoice = async (jobId, kind, value) => {
    submittedChoices.current.add(`${jobId}:${kind}:${value}`);
    await api('POST', `/api/jobs/${jobId}/${kind}`, { value });
    refreshJobs();
  };

  const cancelJob = async (id) => { await api('POST', `/api/jobs/${id}/cancel`); refreshJobs(); };
  const deleteJob = async (id) => { await api('DELETE', `/api/jobs/${id}`); refreshJobs(); };

  // ===== 本地书库 =====
  const fetchLib = useCallback(async (p, start) => {
    const r = await api('GET', `/api/library?path=${encodeURIComponent(p)}&start=${start ? 'true' : 'false'}`);
    if (r.ok && r.json) setLib(r.json);
  }, []);

  useEffect(() => {
    if (engine !== 'ready' || tab !== 'library') return undefined;
    (async () => {
      const s = await window.electronAPI.tomatoStatus();
      if (s.running) setEngineInfo(s);
    })();
    fetchLib(libPath, true);
    const t = setInterval(() => fetchLib(libPath, false), 1200);
    return () => clearInterval(t);
  }, [engine, tab, libPath, fetchLib]);

  const libFull = (rel) => {
    if (!lib?.root) return '';
    return String(lib.root).replace(/[\\/]+$/, '') + '/' + String(rel || '').replace(/\\/g, '/');
  };

  const openItem = async (item) => {
    const full = libFull(item.rel_path);
    const r = await window.electronAPI.openPath(full);
    if (!r.success) setDownloadMsg(`打开失败: ${r.error}`);
  };

  const revealItem = async (item) => {
    await window.electronAPI.showInFolder(libFull(item.rel_path));
  };

  const libItems = (lib?.items || []).filter((i) => {
    if (!libFilter.trim()) return true;
    return i.name.toLowerCase().includes(libFilter.trim().toLowerCase());
  });

  const pathSegs = (lib?.path || '').split('/').filter(Boolean);

  return (
    <div className="tomato-page">
      <div className="tomato-toolbar">
        <div className="tomato-tabs">
          <button className={`tomato-tab ${tab === 'search' ? 'active' : ''}`} onClick={() => setTab('search')}>
            <Search size={14} /> 搜索采集
          </button>
          <button className={`tomato-tab ${tab === 'library' ? 'active' : ''}`} onClick={() => setTab('library')}>
            <Database size={14} /> 本地书库
          </button>
        </div>
        {tab === 'search' && (
          <div className="tomato-search">
            <Search size={16} className="tomato-search-icon" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && doSearch()}
              placeholder={engine === 'ready' ? '搜索番茄小说（书名 / 作者）…' : '等待番茄引擎启动…'}
              disabled={engine !== 'ready'}
            />
            <button className="tomato-btn primary" onClick={doSearch} disabled={!query.trim() || searching || engine !== 'ready'}>
              {searching ? '搜索中…' : '搜索'}
            </button>
          </div>
        )}
        {tab === 'library' && (
          <div className="tomato-search">
            <Search size={16} className="tomato-search-icon" />
            <input
              value={libFilter}
              onChange={(e) => setLibFilter(e.target.value)}
              placeholder="按名称过滤…"
            />
          </div>
        )}
        <div className="tomato-engine">
          <span className={`dot ${engine === 'ready' ? 'ok' : engine === 'error' ? 'bad' : 'wait'}`} />
          <span>
            {engine === 'ready' && `番茄引擎 v${engineInfo?.version || ''}`}
            {engine === 'checking' && '检测引擎…'}
            {engine === 'starting' && '启动引擎…'}
            {engine === 'error' && '引擎未启动'}
          </span>
          {engine === 'error' && (
            <button className="tomato-btn" onClick={startEngine}><RefreshCw size={14} /> 重试</button>
          )}
          <button className="tomato-btn" onClick={() => window.electronAPI.tomatoOpenWebUI()}>
            <ExternalLink size={14} /> Web UI
          </button>
        </div>
      </div>

      {engine === 'error' && (
        <div className="tomato-alert"><AlertCircle size={15} /> {engineError}（保存目录等配置可在 Web UI 中调整）</div>
      )}

      {tab === 'search' && (
        <div className="tomato-body">
          <div className="tomato-left">
            {searchError && <div className="tomato-alert"><AlertCircle size={15} /> {searchError}</div>}
            {results && results.length === 0 && !searchError && (
              <div className="tomato-empty">没有找到相关书籍</div>
            )}
            {results && results.length > 0 && (
              <div className="tomato-selectbar">
                <button
                  className="tomato-btn tiny"
                  onClick={() => {
                    const all = {};
                    results.forEach((b) => { all[b.book_id] = { book_id: b.book_id, title: b.title }; });
                    setChecked(all);
                  }}
                >全选</button>
                {Object.keys(checked).length > 0 && (
                  <>
                    <button className="tomato-btn primary small" onClick={batchDownload}>
                      <Download size={13} /> 批量下载 ({Object.keys(checked).length})
                    </button>
                    <button className="tomato-btn tiny" onClick={() => setChecked({})}>清空选择</button>
                  </>
                )}
              </div>
            )}
            <div className="tomato-grid">
              {(results || []).map((b) => (
                <div key={b.book_id} className={`tomato-card ${selected === b.book_id ? 'active' : ''}`} onClick={() => openBook(b.book_id)}>
                  <button
                    className="tomato-check"
                    title="加入采集队列"
                    onClick={(e) => {
                      e.stopPropagation();
                      setChecked((c) => {
                        const n = { ...c };
                        if (n[b.book_id]) delete n[b.book_id];
                        else n[b.book_id] = { book_id: b.book_id, title: b.title };
                        return n;
                      });
                    }}
                  >
                    {checked[b.book_id] ? <CheckSquare size={16} /> : <Square size={16} />}
                  </button>
                  <div className="tomato-card-title">{b.title}</div>
                  <div className="tomato-card-author">{b.author || '佚名'}</div>
                  <div className="tomato-card-id">ID: {b.book_id}</div>
                </div>
              ))}
            </div>
            {!results && !searchError && engine === 'ready' && (
              <div className="tomato-empty">
                <Flame size={28} />
                <p>输入关键词搜索番茄小说，勾选多本可批量排队下载</p>
              </div>
            )}
          </div>

          <div className="tomato-right">
            {previewLoading && <div className="tomato-empty">加载详情…</div>}
            {previewError && <div className="tomato-alert"><AlertCircle size={15} /> {previewError}</div>}
            {preview && (
              <div className="tomato-detail">
                {preview.cover_url && (
                  <img className="tomato-cover" src={baseUrl + preview.cover_url} alt="cover" />
                )}
                <div className="tomato-detail-info">
                  <div className="tomato-detail-title">{preview.book_name}</div>
                  <div className="tomato-detail-meta">
                    {preview.author && <span>{preview.author}</span>}
                    {preview.category && <span>· {preview.category}</span>}
                    {preview.finished === false && <span>· 连载中</span>}
                    {preview.finished === true && <span>· 已完结</span>}
                  </div>
                  <div className="tomato-detail-stats">
                    <span>章节 {fmtCount(preview.chapter_count)}</span>
                    <span>字数 {fmtCount(preview.word_count)}</span>
                    {preview.score && <span>评分 {preview.score}</span>}
                    {preview.read_count_text && <span>{preview.read_count_text}在读</span>}
                  </div>
                  {preview.tags?.length > 0 && (
                    <div className="tomato-tags">{preview.tags.map((t) => <span key={t}>{t}</span>)}</div>
                  )}
                  {preview.description && <p className="tomato-desc">{preview.description}</p>}
                  <div className="tomato-detail-actions">
                    <button className="tomato-btn primary big" onClick={startDownload}>立即下载</button>
                    <button className="tomato-btn big" onClick={() => addToQueue([{ book_id: selected, title: preview.book_name }])}>
                      加入队列
                    </button>
                  </div>
                  {downloadMsg && <div className="tomato-inline-msg">{downloadMsg}</div>}
                </div>
              </div>
            )}
            {!preview && !previewLoading && !previewError && (
              <div className="tomato-empty placeholder">点击左侧书籍查看详情并下载</div>
            )}
          </div>
        </div>
      )}

      {tab === 'library' && (
        <div className="tomato-body">
          <div className="tomato-lib">
            <div className="tomato-crumb">
              <button className={`crumb-item ${!libPath ? 'active' : ''}`} onClick={() => setLibPath('')}>书库根目录</button>
              {pathSegs.map((s, i) => (
                <React.Fragment key={i}>
                  <ChevronRight size={12} className="crumb-sep" />
                  <button
                    className={`crumb-item ${i === pathSegs.length - 1 ? 'active' : ''}`}
                    onClick={() => setLibPath(pathSegs.slice(0, i + 1).join('/'))}
                  >{s}</button>
                </React.Fragment>
              ))}
              {lib?.running && <span className="crumb-scan">扫描中… {lib.scanned || 0}</span>}
            </div>
            {lib?.error && <div className="tomato-alert"><AlertCircle size={15} /> {lib.error}</div>}
            {libItems.length === 0 && !lib?.running && (
              <div className="tomato-empty">
                <Database size={28} />
                <p>{libFilter ? '没有匹配的条目' : '书库为空，先去「搜索采集」下载几本书'}</p>
              </div>
            )}
            <div className="tomato-lib-list">
              {libItems.map((it) => (
                <div key={it.rel_path} className="tomato-lib-row">
                  <button
                    className="lib-main"
                    onClick={() => (it.kind === 'dir' ? setLibPath(it.rel_path) : openItem(it))}
                    title={it.kind === 'dir' ? '进入目录' : '用默认程序打开'}
                  >
                    {it.kind === 'dir' ? <Folder size={16} /> : <Database size={16} />}
                    <span className="lib-name">{it.name}</span>
                    {it.kind === 'file' && <span className={`lib-ext ext-${it.ext}`}>{it.ext.toUpperCase()}</span>}
                  </button>
                  <span className="lib-meta">
                    {it.kind === 'file' && <span>{fmtSize(it.size)}</span>}
                    <span>{fmtTime(it.modified_ms)}</span>
                  </span>
                  <span className="lib-actions">
                    <button className="tomato-btn tiny" onClick={() => openItem(it)}>{it.kind === 'dir' ? '打开' : '打开'}</button>
                    <button className="tomato-btn tiny" onClick={() => revealItem(it)}>定位</button>
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="tomato-jobs">
        <div className="tomato-jobs-head">
          <div className="tomato-jobs-title">下载任务</div>
          {cfg && (
            <div className="tomato-fmt">
              <span>输出格式</span>
              <button className={`tomato-btn tiny ${cfg.novel_format === 'txt' && !cfg.ask_format_after_download ? 'primary' : ''}`}
                onClick={() => patchCfg({ novel_format: 'txt', ask_format_after_download: false })}>TXT</button>
              <button className={`tomato-btn tiny ${cfg.novel_format === 'epub' && !cfg.ask_format_after_download ? 'primary' : ''}`}
                onClick={() => patchCfg({ novel_format: 'epub', ask_format_after_download: false })}>EPUB</button>
              <label className="tomato-fmt-ask">
                <input
                  type="checkbox"
                  checked={!!cfg.ask_format_after_download}
                  onChange={(e) => patchCfg({ ask_format_after_download: e.target.checked })}
                />
                每次下载前询问
              </label>
            </div>
          )}
        </div>
        {queue.length > 0 && (
          <div className="tomato-queue">
            <span className="queue-label">采集队列 ({queue.length})</span>
            {queue.map((q) => (
              <span key={q.book_id} className="queue-chip" title={`ID: ${q.book_id}`}>
                {q.title || q.book_id}
                <button onClick={() => removeFromQueue(q.book_id)}><X size={11} /></button>
              </span>
            ))}
          </div>
        )}
        {jobs.length === 0 && queue.length === 0 && <div className="tomato-empty small">暂无任务</div>}
        {jobs.map((j) => {
          const p = j.progress;
          const pct = p && p.chapter_total ? Math.floor((p.saved_chapters / p.chapter_total) * 100) : 0;
          return (
            <div key={j.id} className="tomato-job">
              <div className="tomato-job-head">
                <span className={`job-state s-${j.state}`}>{
                  { queued: '排队中', running: '下载中', done: '已完成', failed: '失败', canceled: '已取消' }[j.state] || j.state
                }</span>
                <span className="tomato-job-name">{j.title || j.book_id}</span>
                {j.author && <span className="tomato-job-author">{j.author}</span>}
                <span className="tomato-job-actions">
                  {(j.state === 'queued' || j.state === 'running') && (
                    <button className="tomato-btn tiny" onClick={() => cancelJob(j.id)}>取消</button>
                  )}
                  {j.state !== 'queued' && j.state !== 'running' && (
                    <button className="tomato-btn tiny" onClick={() => deleteJob(j.id)}><X size={12} /></button>
                  )}
                </span>
              </div>
              {(j.state === 'running' || j.state === 'queued') && (
                <div className="tomato-progress"><div className="bar" style={{ width: pct + '%' }} /></div>
              )}
              <div className="tomato-job-sub">
                {p ? `章节 ${p.saved_chapters}/${p.chapter_total}${p.save_phase === 'audiobook' ? ' · 有声书生成中' : ''}` : ''}
                {j.message ? ` ${j.message}` : ''}
              </div>
              {j.format_options?.length > 0 && (
                <div className="tomato-choices">
                  <span>选择输出格式:</span>
                  {j.format_options.map((o) => (
                    <button key={o.value} className="tomato-btn small"
                      disabled={submittedChoices.current.has(`${j.id}:format:${o.value}`)}
                      onClick={() => submitChoice(j.id, 'format', o.value)}>
                      {o.label}
                    </button>
                  ))}
                </div>
              )}
              {j.book_name_options?.length > 0 && (
                <div className="tomato-choices">
                  <span>选择书名:</span>
                  {j.book_name_options.map((o) => (
                    <button key={o.value} className="tomato-btn small"
                      disabled={submittedChoices.current.has(`${j.id}:book_name:${o.value}`)}
                      onClick={() => submitChoice(j.id, 'book_name', o.value)}>
                      {o.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
        {engineInfo?.saveDir && (
          <div className="tomato-savedir">
            小说保存目录: {engineInfo.saveDir}
            <button className="tomato-btn tiny" onClick={() => window.electronAPI.openPath(engineInfo.saveDir)}>打开</button>
          </div>
        )}
      </div>
    </div>
  );
}
