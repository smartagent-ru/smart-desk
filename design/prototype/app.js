/* ==========================================================================
   Cockpit Lite — Интерактивный прототип (Этап 0)
   Автономный прототип без внешних зависимостей и CDN.
   Все данные синтетические и обезличенные.
   ========================================================================== */

(function () {
  'use strict';

  // Встроенные SVG-миниатюры вложений (работают полностью автономно)
  const MOCK_LATENCY_SVG = 'data:image/svg+xml;utf8,' + encodeURIComponent(`
    <svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
      <rect width="640" height="360" fill="#141824"/>
      <rect x="24" y="24" width="592" height="312" rx="14" fill="#1C2233" stroke="#2F3850" stroke-width="1.5"/>
      <text x="48" y="60" fill="#ECEEF3" font-family="system-ui, sans-serif" font-size="18" font-weight="600">API Gateway p95 Latency (ms) — Staging</text>
      <text x="48" y="84" fill="#8D97AB" font-family="system-ui, sans-serif" font-size="13">До и после оптимизации пула соединений (02:15 МСК)</text>
      <line x1="48" y1="280" x2="588" y2="280" stroke="#313A52" stroke-width="1"/>
      <line x1="48" y1="220" x2="588" y2="220" stroke="#283045" stroke-dasharray="4 4"/>
      <line x1="48" y1="160" x2="588" y2="160" stroke="#283045" stroke-dasharray="4 4"/>
      <path d="M56 138 L130 144 L210 132 L290 152 L340 218 L420 236 L500 242 L576 246" fill="none" stroke="#B6ABFF" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M56 138 L130 144 L210 132 L290 152 L340 218 L420 236 L500 242 L576 246 L576 280 L56 280 Z" fill="#B6ABFF" fill-opacity="0.12"/>
      <line x1="315" y1="108" x2="315" y2="280" stroke="#5CD69C" stroke-width="1.5" stroke-dasharray="5 4"/>
      <rect x="326" y="114" width="154" height="28" rx="6" fill="#157A4B"/>
      <text x="338" y="133" fill="#FFFFFF" font-family="system-ui, sans-serif" font-size="12.5" font-weight="600">Патч v2.4: −64% p95</text>
      <text x="56" y="304" fill="#8D97AB" font-family="monospace" font-size="12">01:40</text>
      <text x="200" y="304" fill="#8D97AB" font-family="monospace" font-size="12">01:55</text>
      <text x="344" y="304" fill="#8D97AB" font-family="monospace" font-size="12">02:10</text>
      <text x="538" y="304" fill="#8D97AB" font-family="monospace" font-size="12">02:25</text>
    </svg>
  `);

  const MOCK_UPLOAD_SVG = 'data:image/svg+xml;utf8,' + encodeURIComponent(`
    <svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
      <rect width="640" height="360" fill="#F5F6F8"/>
      <rect x="28" y="28" width="584" height="304" rx="14" fill="#FFFFFF" stroke="#CBD1DF" stroke-width="1.5"/>
      <text x="52" y="66" fill="#222631" font-family="system-ui, sans-serif" font-size="18" font-weight="600">Снимок экрана — Панель метрик</text>
      <rect x="52" y="92" width="164" height="96" rx="10" fill="#EEF0FD"/>
      <text x="68" y="122" fill="#4437C5" font-family="system-ui, sans-serif" font-size="13" font-weight="600">RSS сервера</text>
      <text x="68" y="162" fill="#222631" font-family="system-ui, sans-serif" font-size="28" font-weight="700">68 МиБ</text>
      <rect x="234" y="92" width="164" height="96" rx="10" fill="#E7F6EE"/>
      <text x="250" y="122" fill="#157A4B" font-family="system-ui, sans-serif" font-size="13" font-weight="600">Спят (0 МБ)</text>
      <text x="250" y="162" fill="#222631" font-family="system-ui, sans-serif" font-size="28" font-weight="700">9 / 12</text>
      <rect x="416" y="92" width="172" height="96" rx="10" fill="#FEF3DF"/>
      <text x="432" y="122" fill="#9A5700" font-family="system-ui, sans-serif" font-size="13" font-weight="600">Пробуждение p95</text>
      <text x="432" y="162" fill="#222631" font-family="system-ui, sans-serif" font-size="28" font-weight="700">1.2 с</text>
      <rect x="52" y="212" width="536" height="92" rx="10" fill="#F5F6F8"/>
      <text x="70" y="246" fill="#50586A" font-family="monospace" font-size="13.5">GET /api/chats/release-v24/messages?limit=40  →  200 OK (18 ms)</text>
      <text x="70" y="276" fill="#157A4B" font-family="monospace" font-size="13.5">WS reconnect cursor seq=1482  →  0 duplicates</text>
    </svg>
  `);

  // Каталог движков, моделей и аккаунтов с квотами
  const ENGINE_GROUPS = [
    {
      engine: 'Antigravity',
      updated: 'обн. 02:35 МСК',
      items: [
        { id: 'agy-gemini-pro', model: 'Gemini 2.5 Pro', short: 'Gemini 2.5 Pro', profile: 'Профиль A (рабочий)', quotaPct: 82, quotaText: '82% квоты · 1M контекст', driver: 'agy · stream-json' },
        { id: 'agy-gemini-flash', model: 'Gemini 2.5 Flash', short: 'Gemini Flash', profile: 'Профиль B (быстрый)', quotaPct: 94, quotaText: '94% квоты · 1M контекст', driver: 'agy · stream-json' }
      ]
    },
    {
      engine: 'Codex',
      updated: 'обн. 02:34 МСК',
      items: [
        { id: 'codex-gpt5', model: 'GPT-5 Codex', short: 'GPT-5 Codex', profile: 'Основной CLI-профиль', quotaPct: 68, quotaText: '68% недельного окна · нативный /goal', driver: 'codex app-server' },
        { id: 'codex-mini', model: 'GPT-5 Codex Mini', short: 'Codex Mini', profile: 'Резервный профиль', quotaPct: 91, quotaText: '91% окна · быстрые правки', driver: 'codex app-server' }
      ]
    },
    {
      engine: 'Claude',
      updated: 'обн. 02:31 МСК',
      items: [
        { id: 'claude-sonnet', model: 'Claude Sonnet 4.5', short: 'Sonnet 4.5', profile: 'Подписка Pro #1', quotaPct: 34, quotaText: '34% до сброса в 06:00 МСК', warn: true, driver: 'claude -p stream-json' },
        { id: 'claude-opus', model: 'Claude Opus 4.1', short: 'Opus 4.1', profile: 'Подписка Max #2', quotaPct: 76, quotaText: '76% окна · глубокий анализ', driver: 'claude -p stream-json' }
      ]
    },
    {
      engine: 'OpenAI-API',
      updated: 'обн. 02:30 МСК',
      items: [
        { id: 'api-deepseek', model: 'DeepSeek-V3.2', short: 'DeepSeek-V3.2', profile: 'Внешний HTTP/SSE', quotaPct: 88, quotaText: 'Баланс $42.10 · без локальных CLI', driver: 'openai-compat' }
      ]
    }
  ];

  // 6 реалистичных чатов с разными состояниями
  const INITIAL_CHATS = [
    {
      id: 'release-v24',
      title: 'Релиз API v2.4',
      pinned: true,
      unread: 0,
      status: 'running',
      statusText: 'Работает · шаг 3/7',
      updatedAt: '02:38',
      modelId: 'agy-gemini-pro',
      effort: 'high',
      sessionId: 'chat_rel_2409a',
      cwd: '/workspace/api-gateway',
      context: { used: 64000, limit: 1000000, source: 'agy · stream-json', updatedAgo: '12 с назад' },
      progress: { active: true, action: 'Прогоняю интеграционные тесты шлюза', step: 3, total: 7, elapsedSec: 84 },
      goal: {
        state: 'active',
        title: 'Довести релиз API v2.4 до зелёного smoke-теста и отчёта',
        criteria: 'Все интеграционные тесты проходят, p95 ниже 45 мс, готов changelog.'
      },
      delegates: [
        {
          id: 'del-101',
          name: 'Нагрузочный прогон шлюза',
          role: 'QA-инженер',
          status: 'running',
          duration: '01:12',
          summary: 'Проверяет 500 RPS на /v2/orders и сбор p95/p99.',
          details: 'wrk -t4 -c64 -d60s http://staging-gw.example/v2/orders\nТекущий p95: 38.4 ms | Ошибок: 0 | Соединения: стабильны'
        },
        {
          id: 'del-102',
          name: 'Аудит миграции схемы v2.4',
          role: 'Ревьюер БД',
          status: 'done',
          duration: '00:46',
          summary: 'Проверены индексы и обратная совместимость при откате.',
          details: 'Найдено 0 блокирующих ALTER TABLE.\nВсе новые колонки nullable с безопасным дефолтом.'
        }
      ],
      messages: [
        {
          id: 'm-101',
          day: 'Вчера',
          role: 'user',
          author: 'Вы',
          time: '23:18',
          text: 'Нужно проверить всплеск задержек на шлюзе перед релизом v2.4 и собрать минимальный патч без переписывания пула.',
          receipt: { kind: 'delivered', label: 'Доставлено' }
        },
        {
          id: 'm-102',
          day: 'Вчера',
          role: 'assistant',
          author: 'Агент · Gemini 2.5 Pro',
          time: '23:20',
          text: 'Нашли причину: keep-alive соединения закрывались раньше таймаута балансировщика, из-за чего под нагрузкой росли повторные TLS-рукопожатия. Вот точечная правка конфигурации пула:',
          code: {
            lang: 'ts',
            content: `export const upstreamPoolConfig = {\n  keepAliveTimeoutMs: 65_000,\n  maxConnectionsPerOrigin: 128,\n  pipelining: 1,\n  headersTimeoutMs: 15_000,\n  retryOnResetIdempotentOnly: true, // защищает от дублей POST при обрыве сокета\n};`
          }
        },
        {
          id: 'm-103',
          day: 'Сегодня',
          role: 'assistant',
          author: 'Агент · Gemini 2.5 Pro',
          time: '02:26',
          text: 'Применили правку на тестовом стенде. Задержка p95 упала на 64%, скачки исчезли. Прикрепляю график замера:',
          image: {
            src: MOCK_LATENCY_SVG,
            caption: 'latency-p95-staging.png · 142 КБ'
          }
        },
        {
          id: 'm-104',
          day: 'Сегодня',
          role: 'user',
          author: 'Вы',
          time: '02:34',
          quote: {
            targetId: 'm-102',
            author: 'Агент · Gemini 2.5 Pro',
            text: 'Нашли причину: keep-alive соединения закрывались раньше таймаута балансировщика…'
          },
          text: 'Отлично! Прогони интеграционные тесты и нагрузочный профиль на 500 RPS, потом соберём релизный чек-лист.',
          receipt: { kind: 'received', label: 'Получено движком' }
        },
        {
          id: 'm-105',
          day: 'Сегодня',
          role: 'user',
          author: 'Вы',
          time: '02:37',
          text: 'И проверь отдельно, что при рестарте воркера очередь не теряет последний билет.',
          receipt: { kind: 'uncertain', label: 'Спорная доставка' }
        }
      ]
    },
    {
      id: 'funnel-analytics',
      title: 'Аналитика воронки',
      pinned: true,
      unread: 0,
      status: 'asleep',
      statusText: 'Спит · 0 МБ RAM',
      updatedAt: '01:52',
      modelId: 'codex-gpt5',
      effort: 'medium',
      sessionId: 'chat_anl_8821c',
      cwd: '/workspace/analytics-sql',
      context: { used: 41000, limit: 256000, source: 'codex app-server', updatedAgo: '46 мин назад' },
      progress: { active: false, action: '', step: 0, total: 0, elapsedSec: 0 },
      goal: { state: 'none', title: '', criteria: '' },
      delegates: [],
      messages: [
        {
          id: 'm-201',
          day: 'Сегодня',
          role: 'user',
          author: 'Вы',
          time: '01:45',
          text: 'Сравни конверсию мобильной регистрации до и после упрощения формы.',
          receipt: { kind: 'delivered', label: 'Доставлено' }
        },
        {
          id: 'm-202',
          day: 'Сегодня',
          role: 'assistant',
          author: 'Агент · GPT-5 Codex',
          time: '01:52',
          text: 'Конверсия на шаге подтверждения выросла с 41,2% до 48,7% (+7,5 п.п.). После 5 минут простоя процесс CLI выгружен в сон для экономии памяти — история доступна сразу, при новом сообщении чат проснётся за ~1,2 с.'
        }
      ]
    },
    {
      id: 'db-migration',
      title: 'Миграция БД',
      pinned: false,
      unread: 1,
      status: 'error',
      statusText: 'Обрыв потока · 142 мин',
      updatedAt: '02:11',
      modelId: 'agy-gemini-pro',
      effort: 'high',
      sessionId: 'chat_dbm_5190f',
      cwd: '/workspace/billing-db',
      errorBanner: 'Соединение agy прервано (stream input cancelled через 142 мин). Очередь сохранена, можно восстановить тот же сеанс.',
      approval: {
        pending: true,
        command: 'psql -d billing_stage -c "CREATE INDEX CONCURRENTLY idx_invoices_org_created ON invoices (org_id, created_at DESC);"',
        reason: 'Создание индекса на staging-базе без блокировки записей'
      },
      context: { used: 148000, limit: 1000000, source: 'agy · stream-json', updatedAgo: '27 мин назад' },
      progress: { active: false, action: '', step: 0, total: 0, elapsedSec: 0 },
      goal: { state: 'none', title: '', criteria: '' },
      delegates: [],
      messages: [
        {
          id: 'm-301',
          day: 'Сегодня',
          role: 'user',
          author: 'Вы',
          time: '02:04',
          text: 'Подготовь безопасный индекс для таблицы счетов и проверь план запроса на staging.',
          receipt: { kind: 'delivered', label: 'Доставлено' }
        },
        {
          id: 'm-302',
          day: 'Сегодня',
          role: 'assistant',
          author: 'Агент · Gemini 2.5 Pro',
          time: '02:09',
          text: 'План запроса проверен: Seq Scan уходит полностью, оценка стоимости падает в 18 раз. Запросил подтверждение CLI на выполнение команды ниже.'
        }
      ]
    },
    {
      id: 'design-system',
      title: 'Дизайн-система UI',
      pinned: false,
      unread: 2,
      status: 'goal',
      statusText: 'Цель на паузе',
      updatedAt: '00:44',
      modelId: 'claude-sonnet',
      effort: 'medium',
      sessionId: 'chat_ui_3092b',
      cwd: '/workspace/design-tokens',
      context: { used: null, limit: null, source: 'нет телеметрии', updatedAgo: '—' },
      progress: { active: false, action: '', step: 0, total: 0, elapsedSec: 0 },
      goal: {
        state: 'paused',
        title: 'Сверить контрастность всех токенов светлой и тёмной тем ≥ 4.5:1',
        criteria: 'Проверены пары текст/фон, состояния фокуса и бейджи статусов.'
      },
      delegates: [],
      messages: [
        {
          id: 'm-401',
          day: 'Вчера',
          role: 'assistant',
          author: 'Агент · Sonnet 4.5',
          time: '00:44',
          text: 'Проверили 28 цветовых пар. Светлый индиго на тёмном графите даёт контраст 8.9:1. Цель поставлена на паузу до утверждения шкалы радиусов. Обратите внимание: у этого сеанса намеренно показано состояние «нет данных телеметрии» в кольце контекста.'
        }
      ]
    },
    {
      id: 'payment-tests',
      title: 'Автотесты оплаты',
      pinned: false,
      unread: 4,
      status: 'ready',
      statusText: 'Готов · 1 делегат с ошибкой',
      updatedAt: 'Вчера',
      modelId: 'codex-mini',
      effort: 'low',
      sessionId: 'chat_pay_7721e',
      cwd: '/workspace/checkout-e2e',
      context: { used: 192000, limit: 256000, source: 'codex app-server', updatedAgo: '3 ч назад' },
      progress: { active: false, action: '', step: 0, total: 0, elapsedSec: 0 },
      goal: { state: 'none', title: '', criteria: '' },
      delegates: [
        {
          id: 'del-501',
          name: 'E2E возврат платежа',
          role: 'Тестировщик',
          status: 'done',
          duration: '00:38',
          summary: '14 из 14 сценариев возврата прошли без замечаний.',
          details: 'PASS tests/refund.spec.ts (38.1s)\nВсе вебхуки доставлены с корректной подписью.'
        },
        {
          id: 'del-502',
          name: 'Тест 3DS-таймаута',
          role: 'Тестировщик',
          status: 'failed',
          duration: '00:54',
          summary: 'Таймаут песочницы банка (504 Gateway Timeout).',
          details: 'Error: Sandbox 3DS endpoint returned HTTP 504 after 30000ms.\nРекомендация: перевести тест на локальный мок-шлюз.'
        }
      ],
      messages: [
        {
          id: 'm-501',
          day: 'Вчера',
          role: 'assistant',
          author: 'Агент · Codex Mini',
          time: '21:14',
          text: 'Ночной прогон завершён: 14 сценариев возврата зелёные, один фоновый делегат по 3DS-таймауту упал с 504 от песочницы. Подробности доступны в панели делегатов.'
        }
      ]
    },
    {
      id: 'new-chat',
      title: 'Новый диалог',
      pinned: false,
      unread: 0,
      status: 'ready',
      statusText: 'Пустой чат',
      updatedAt: 'Сейчас',
      modelId: 'api-deepseek',
      effort: 'medium',
      sessionId: 'chat_new_0001',
      cwd: '/workspace/sandbox',
      context: { used: 0, limit: 128000, source: 'openai-compat', updatedAgo: 'только что' },
      progress: { active: false, action: '', step: 0, total: 0, elapsedSec: 0 },
      goal: { state: 'none', title: '', criteria: '' },
      delegates: [],
      messages: []
    }
  ];

  // ========================================================================
  // Состояние приложения
  // ========================================================================

  const state = {
    chats: INITIAL_CHATS,
    activeChatId: 'release-v24',
    filter: 'all',
    search: '',
    theme: 'auto',
    drawerOpen: false,
    panelOpen: false,
    panelTab: 'delegates',
    offline: false,
    wakingChatId: null,
    drafts: loadDrafts(),
    quotes: {},       // chatId -> { targetId, author, text }
    attachments: {},  // chatId -> { src, name }
    expandedDelegates: { 'del-101': true },
    scrollAnchors: {} // chatId -> msgId
  };

  function loadDrafts() {
    try {
      const raw = localStorage.getItem('cockpit_lite_drafts_v1');
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function saveDrafts() {
    try {
      localStorage.setItem('cockpit_lite_drafts_v1', JSON.stringify(state.drafts));
    } catch {
      // ignore storage errors
    }
  }

  // ========================================================================
  // DOM-ссылки
  // ========================================================================

  const el = {
    previewBar: document.getElementById('previewBar'),
    closePreviewBtn: document.getElementById('closePreviewBtn'),
    togglePreviewFromSidebar: document.getElementById('togglePreviewFromSidebar'),
    appStage: document.getElementById('appStage'),
    sidebar: document.getElementById('sidebar'),
    drawerBackdrop: document.getElementById('drawerBackdrop'),
    closeDrawerBtn: document.getElementById('closeDrawerBtn'),
    headerBackBtn: document.getElementById('headerBackBtn'),
    thumbChatsBtn: document.getElementById('thumbChatsBtn'),
    chatSearch: document.getElementById('chatSearch'),
    chatFilters: document.getElementById('chatFilters'),
    chatList: document.getElementById('chatList'),
    chatTitle: document.getElementById('chatTitle'),
    chatSubtitle: document.getElementById('chatSubtitle'),
    headerGoalChip: document.getElementById('headerGoalChip'),
    modelTriggerBtn: document.getElementById('modelTriggerBtn'),
    modelPillLabel: document.getElementById('modelPillLabel'),
    panelToggleBtn: document.getElementById('panelToggleBtn'),
    delegateBadge: document.getElementById('delegateBadge'),
    quickThemeBtn: document.getElementById('quickThemeBtn'),
    statusBanners: document.getElementById('statusBanners'),
    feedContainer: document.getElementById('feedContainer'),
    feedInner: document.getElementById('feedInner'),
    liveProgress: document.getElementById('liveProgress'),
    progressAction: document.getElementById('progressAction'),
    progressStep: document.getElementById('progressStep'),
    progressTimer: document.getElementById('progressTimer'),
    stopTurnBtn: document.getElementById('stopTurnBtn'),
    quotePreview: document.getElementById('quotePreview'),
    quotePreviewAuthor: document.getElementById('quotePreviewAuthor'),
    quotePreviewText: document.getElementById('quotePreviewText'),
    clearQuoteBtn: document.getElementById('clearQuoteBtn'),
    attachPreview: document.getElementById('attachPreview'),
    attachPreviewImg: document.getElementById('attachPreviewImg'),
    attachPreviewName: document.getElementById('attachPreviewName'),
    clearAttachBtn: document.getElementById('clearAttachBtn'),
    composerInput: document.getElementById('composerInput'),
    attachBtn: document.getElementById('attachBtn'),
    fileInput: document.getElementById('fileInput'),
    contextRingBtn: document.getElementById('contextRingBtn'),
    contextRingFill: document.getElementById('contextRingFill'),
    contextRingLabel: document.getElementById('contextRingLabel'),
    sendBtn: document.getElementById('sendBtn'),
    panelBackdrop: document.getElementById('panelBackdrop'),
    detailsPanel: document.getElementById('detailsPanel'),
    closePanelBtn: document.getElementById('closePanelBtn'),
    detailsBody: document.getElementById('detailsBody'),
    contextPopover: document.getElementById('contextPopover'),
    closeContextPopover: document.getElementById('closeContextPopover'),
    contextPopoverBody: document.getElementById('contextPopoverBody'),
    modelBackdrop: document.getElementById('modelBackdrop'),
    modelDialog: document.getElementById('modelDialog'),
    modelDialogSub: document.getElementById('modelDialogSub'),
    closeModelDialog: document.getElementById('closeModelDialog'),
    effortSelector: document.getElementById('effortSelector'),
    modelGroups: document.getElementById('modelGroups'),
    lightbox: document.getElementById('lightbox'),
    lightboxImg: document.getElementById('lightboxImg'),
    lightboxCaption: document.getElementById('lightboxCaption'),
    closeLightboxBtn: document.getElementById('closeLightboxBtn'),
    toast: document.getElementById('toast')
  };

  // ========================================================================
  // Вспомогательные функции
  // ========================================================================

  function getActiveChat() {
    return state.chats.find(c => c.id === state.activeChatId) || state.chats[0];
  }

  function findModelById(modelId) {
    for (const group of ENGINE_GROUPS) {
      const found = group.items.find(item => item.id === modelId);
      if (found) return { ...found, engine: group.engine, updated: group.updated };
    }
    return { ...ENGINE_GROUPS[0].items[0], engine: ENGINE_GROUPS[0].engine, updated: ENGINE_GROUPS[0].updated };
  }

  function formatDuration(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function formatTokens(n) {
    if (n === null || n === undefined) return '—';
    if (n >= 1000000) return `${(n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1)}M`;
    if (n >= 1000) return `${Math.round(n / 1000)}K`;
    return String(n);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function isMobileViewport() {
    if (el.appStage.classList.contains('is-preview-390')) return true;
    if (el.appStage.classList.contains('is-preview-800') || el.appStage.classList.contains('is-preview-1440')) return false;
    return window.innerWidth < 720;
  }

  function isDesktopViewport() {
    if (el.appStage.classList.contains('is-preview-1440')) return true;
    if (el.appStage.classList.contains('is-preview-390') || el.appStage.classList.contains('is-preview-800')) return false;
    return window.innerWidth >= 1200;
  }

  let toastTimer = null;
  function showToast(msg) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, 2600);
  }

  function statusTagClass(status) {
    switch (status) {
      case 'running': return 'status-tag--running';
      case 'asleep': return 'status-tag--asleep';
      case 'error': return 'status-tag--error';
      case 'goal': return 'status-tag--goal';
      default: return 'status-tag--ready';
    }
  }

  function statusIconSvg(status) {
    if (status === 'running') {
      return '<svg viewBox="0 0 14 14" width="12" height="12" fill="currentColor" aria-hidden="true"><circle cx="7" cy="7" r="4"/></svg>';
    }
    if (status === 'asleep') {
      return '<svg viewBox="0 0 14 14" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M9.5 3.5A4.2 4.2 0 1010.8 9.8 3.4 3.4 0 019.5 3.5z"/></svg>';
    }
    if (status === 'error') {
      return '<svg viewBox="0 0 14 14" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="5"/><path d="M7 4.5v3M7 9.6h.01"/></svg>';
    }
    if (status === 'goal') {
      return '<svg viewBox="0 0 14 14" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="7" cy="7" r="5"/><circle cx="7" cy="7" r="2"/></svg>';
    }
    return '<svg viewBox="0 0 14 14" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 7.2L6 9.6l4.8-5"/></svg>';
  }

  function receiptIconSvg(kind) {
    if (kind === 'queued') {
      return '<svg viewBox="0 0 14 14" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="5"/><path d="M7 4.5V7l1.8 1.2"/></svg>';
    }
    if (kind === 'received') {
      return '<svg viewBox="0 0 14 14" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7.3L5.8 10 11 4.4"/></svg>';
    }
    if (kind === 'delivered') {
      return '<svg viewBox="0 0 16 14" width="14" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 7.5L4.5 10.2 9.8 4.4M6.8 10.2l1.2 0L13.8 4.4"/></svg>';
    }
    return '<svg viewBox="0 0 14 14" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M7 2.2L12.2 11.2H1.8L7 2.2z"/><path d="M7 5.5v2.4M7 9.7h.01"/></svg>';
  }

  // ========================================================================
  // Тема оформления
  // ========================================================================

  function applyTheme(theme) {
    state.theme = theme;
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('cockpit_lite_theme_v1', theme);
    } catch {
      // ignore
    }
    document.querySelectorAll('[data-theme-set]').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.themeSet === theme);
    });
  }

  function cycleTheme() {
    const order = ['auto', 'light', 'dark'];
    const next = order[(order.indexOf(state.theme) + 1) % order.length];
    applyTheme(next);
    const names = { auto: 'Тема: Авто', light: 'Тема: Светлая', dark: 'Тема: Тёмная' };
    showToast(names[next]);
  }

  // ========================================================================
  // Рендеринг списка чатов
  // ========================================================================

  function renderChatList() {
    const q = state.search.trim().toLowerCase();
    const filtered = state.chats.filter(chat => {
      if (state.filter === 'running' && chat.status !== 'running') return false;
      if (state.filter === 'unread' && chat.unread <= 0) return false;
      if (state.filter === 'asleep' && chat.status !== 'asleep') return false;
      if (q) {
        const lastMsg = chat.messages[chat.messages.length - 1];
        const hay = `${chat.title} ${chat.statusText} ${lastMsg ? lastMsg.text : ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      el.chatList.innerHTML = '<div class="chat-list-empty">Чаты по фильтру не найдены</div>';
      return;
    }

    el.chatList.innerHTML = filtered.map(chat => {
      const active = chat.id === state.activeChatId;
      const lastMsg = chat.messages[chat.messages.length - 1];
      const draft = state.drafts[chat.id];
      const preview = draft
        ? `Черновик: ${draft}`
        : (lastMsg ? lastMsg.text : 'Нет сообщений — начните диалог');

      return `
        <button type="button" class="chat-item ${active ? 'is-active' : ''}" data-chat-id="${chat.id}" role="listitem" aria-current="${active ? 'true' : 'false'}">
          <div class="chat-item__top">
            <div class="chat-item__title-wrap">
              ${chat.pinned ? '<span class="chat-item__pin" title="Закреплённый чат" aria-label="Закреплён"><svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><path d="M9.8 2.2l4 4-1.2 1.2-1.1-.4-2.4 2.4.5 2.2-1.1 1.1-2.3-2.3-3.1 3.1-1-1 3.1-3.1-2.3-2.3 1.1-1.1 2.2.5 2.4-2.4-.4-1.1 1.2-1.2z"/></svg></span>' : ''}
              <span class="chat-item__title">${escapeHtml(chat.title)}</span>
            </div>
            <span class="chat-item__time">${escapeHtml(chat.updatedAt)}</span>
          </div>
          <div class="chat-item__preview">${escapeHtml(preview)}</div>
          <div class="chat-item__bottom">
            <span class="status-tag ${statusTagClass(chat.status)}">
              ${statusIconSvg(chat.status)}
              <span>${escapeHtml(chat.statusText)}</span>
            </span>
            ${chat.unread > 0 ? `<span class="unread-pill" aria-label="Непрочитанных: ${chat.unread}">${chat.unread}</span>` : ''}
          </div>
        </button>
      `;
    }).join('');
  }

  // ========================================================================
  // Рендеринг шапки, баннеров и кольца контекста
  // ========================================================================

  function renderHeader() {
    const chat = getActiveChat();
    const model = findModelById(chat.modelId);

    el.chatTitle.textContent = chat.title;
    el.chatSubtitle.textContent = `${chat.statusText} · ${model.engine}`;

    if (chat.goal && chat.goal.state !== 'none') {
      el.headerGoalChip.hidden = false;
      el.headerGoalChip.className = `goal-chip ${chat.goal.state === 'active' ? 'goal-chip--active' : 'goal-chip--paused'}`;
      el.headerGoalChip.textContent = chat.goal.state === 'active' ? '/goal · активна' : '/goal · пауза';
    } else {
      el.headerGoalChip.hidden = true;
    }

    el.modelPillLabel.textContent = `${model.short} · ${chat.effort}`;

    const runningDelegates = chat.delegates.filter(d => d.status === 'running').length;
    const failedDelegates = chat.delegates.filter(d => d.status === 'failed').length;
    const badgeCount = runningDelegates || failedDelegates;
    if (badgeCount > 0) {
      el.delegateBadge.hidden = false;
      el.delegateBadge.textContent = String(badgeCount);
    } else {
      el.delegateBadge.hidden = true;
    }

    el.panelToggleBtn.classList.toggle('is-active', state.panelOpen);
    el.panelToggleBtn.setAttribute('aria-expanded', String(state.panelOpen));
  }

  function renderBanners() {
    const chat = getActiveChat();
    const parts = [];

    if (state.offline) {
      parts.push(`
        <div class="banner banner--offline">
          <div class="banner__main">
            <strong>Нет связи с сервером.</strong> Черновики и очередь сохраняются локально, переподключение…
          </div>
          <button type="button" class="banner__btn" data-banner-action="reconnect">Подключить</button>
        </div>
      `);
    }

    if (state.wakingChatId === chat.id) {
      parts.push(`
        <div class="banner banner--wake">
          <div class="banner__main">
            <span class="pulse-dot" aria-hidden="true"></span>
            <span>Восстанавливаем чат… 1.2 с (история уже доступна)</span>
          </div>
        </div>
      `);
    }

    if (chat.status === 'error' && chat.errorBanner) {
      parts.push(`
        <div class="banner banner--error">
          <div class="banner__main">
            <span>${escapeHtml(chat.errorBanner)}</span>
          </div>
          <button type="button" class="banner__btn" data-banner-action="recover">Восстановить</button>
        </div>
      `);
    }

    el.statusBanners.innerHTML = parts.join('');
  }

  function renderContextRing() {
    const chat = getActiveChat();
    const ctx = chat.context;
    const circumference = 2 * Math.PI * 10.5; // ~65.97

    if (ctx.used === null || ctx.limit === null) {
      el.contextRingFill.style.strokeDashoffset = String(circumference);
      el.contextRingLabel.textContent = '—';
      el.contextRingBtn.setAttribute('aria-label', 'Контекст: нет данных телеметрии');
      return;
    }

    const pct = Math.min(100, Math.round((ctx.used / ctx.limit) * 100));
    const offset = circumference * (1 - pct / 100);
    el.contextRingFill.style.strokeDashoffset = String(offset.toFixed(2));
    el.contextRingLabel.textContent = `${pct}%`;
    el.contextRingBtn.setAttribute('aria-label', `Контекст заполнен на ${pct}%`);
  }

  function renderLiveProgress() {
    const chat = getActiveChat();
    if (chat.progress && chat.progress.active) {
      el.liveProgress.hidden = false;
      el.progressAction.textContent = chat.progress.action;
      el.progressStep.textContent = `Шаг ${chat.progress.step}/${chat.progress.total}`;
      el.progressTimer.textContent = formatDuration(chat.progress.elapsedSec);
    } else {
      el.liveProgress.hidden = true;
    }
  }

  // ========================================================================
  // Рендеринг ленты сообщений
  // ========================================================================

  function renderFeed() {
    const chat = getActiveChat();

    if (chat.messages.length === 0) {
      el.feedInner.innerHTML = `
        <div class="empty-feed">
          <div class="empty-feed__icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 12a8.5 8.5 0 01-12.4 7.5L3 21l1.5-5.6A8.5 8.5 0 1121 12z"/>
            </svg>
          </div>
          <h2 class="empty-feed__title">Пустая лента чата</h2>
          <p class="empty-feed__desc">Напишите задачу, прикрепите скриншот или выберите быстрый сценарий. Сообщение получит билет очереди и квитанцию доставки.</p>
          <div class="quick-prompts">
            <button type="button" class="quick-prompt-btn" data-quick-prompt="Проверь статус сервисов и расход RAM">Статус и RAM</button>
            <button type="button" class="quick-prompt-btn" data-quick-prompt="Собери план релиза и запусти smoke-тест">План релиза</button>
            <button type="button" class="quick-prompt-btn" data-quick-prompt="/goal Подготовить отчёт по метрикам за неделю">Задать /goal</button>
          </div>
        </div>
      `;
      return;
    }

    let lastDay = null;
    const html = [];

    for (const msg of chat.messages) {
      if (msg.day && msg.day !== lastDay) {
        lastDay = msg.day;
        html.push(`<div class="day-divider"><span>${escapeHtml(msg.day)}</span></div>`);
      }

      const quoteHtml = msg.quote
        ? `
          <button type="button" class="msg-quote" data-jump-to="${escapeHtml(msg.quote.targetId)}" title="Перейти к оригинальному сообщению">
            <span class="msg-quote__bar" aria-hidden="true"></span>
            <span class="msg-quote__content">
              <span class="msg-quote__author">${escapeHtml(msg.quote.author)}</span>
              <span class="msg-quote__snippet">${escapeHtml(msg.quote.text)}</span>
            </span>
          </button>
        `
        : '';

      const codeHtml = msg.code
        ? `
          <div class="code-block">
            <div class="code-block__head">
              <span class="code-block__lang">${escapeHtml(msg.code.lang)}</span>
              <button type="button" class="code-block__copy" data-copy-code="${escapeHtml(msg.id)}">Копировать</button>
            </div>
            <pre><code>${escapeHtml(msg.code.content)}</code></pre>
          </div>
        `
        : '';

      const imageHtml = msg.image
        ? `
          <button type="button" class="msg-image-btn" data-open-lightbox="${escapeHtml(msg.id)}" aria-label="Открыть изображение ${escapeHtml(msg.image.caption)}">
            <img src="${msg.image.src}" alt="${escapeHtml(msg.image.caption)}" />
            <span class="msg-image-caption">
              <span>${escapeHtml(msg.image.caption)}</span>
              <span>Открыть</span>
            </span>
          </button>
        `
        : '';

      const receiptHtml = msg.receipt
        ? `
          <span class="receipt receipt--${msg.receipt.kind}">
            ${receiptIconSvg(msg.receipt.kind)}
            <span>${escapeHtml(msg.receipt.label)}</span>
          </span>
          ${msg.receipt.kind === 'uncertain' ? `<button type="button" class="retry-btn" data-retry-msg="${escapeHtml(msg.id)}">Повторить</button>` : ''}
        `
        : '';

      html.push(`
        <article class="msg msg--${msg.role}" id="msg-${escapeHtml(msg.id)}" data-msg-id="${escapeHtml(msg.id)}">
          <div class="msg__meta-top">
            <span class="msg__author">${escapeHtml(msg.author)}</span>
            <span>${escapeHtml(msg.time)}</span>
          </div>
          <div class="msg__bubble">
            ${quoteHtml}
            ${msg.text ? `<div class="msg__text"><p>${escapeHtml(msg.text)}</p></div>` : ''}
            ${codeHtml}
            ${imageHtml}
          </div>
          <div class="msg__footer">
            ${receiptHtml}
            <div class="msg-actions">
              <button type="button" class="msg-action-btn" data-quote-msg="${escapeHtml(msg.id)}">Ответить</button>
              <button type="button" class="msg-action-btn" data-copy-msg="${escapeHtml(msg.id)}">Копировать</button>
            </div>
          </div>
        </article>
      `);
    }

    // Карточка ожидания разрешения CLI (если есть у чата)
    if (chat.approval && chat.approval.pending) {
      html.push(`
        <div class="approval-card" role="region" aria-label="Запрос разрешения CLI">
          <div class="approval-card__title">
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 2.2L14 13H2L8 2.2z"/><path d="M8 6.2v3M8 11.2h.01"/></svg>
            <span>Ожидание разрешения CLI</span>
          </div>
          <div style="font-size:13.5px; color: var(--text-primary);">${escapeHtml(chat.approval.reason)}</div>
          <div class="approval-card__cmd">${escapeHtml(chat.approval.command)}</div>
          <div class="approval-card__actions">
            <button type="button" class="btn-primary" data-approval-decision="allow">Разрешить один раз</button>
            <button type="button" class="btn-secondary" data-approval-decision="deny">Отклонить</button>
          </div>
        </div>
      `);
    }

    el.feedInner.innerHTML = html.join('');
  }

  // ========================================================================
  // Рендеринг композера (черновик, цитата, вложение)
  // ========================================================================

  function renderComposerState() {
    const chatId = state.activeChatId;
    const draft = state.drafts[chatId] || '';
    if (el.composerInput.value !== draft) {
      el.composerInput.value = draft;
    }
    autoResizeTextarea();

    const quote = state.quotes[chatId];
    if (quote) {
      el.quotePreview.hidden = false;
      el.quotePreviewAuthor.textContent = quote.author;
      el.quotePreviewText.textContent = quote.text;
    } else {
      el.quotePreview.hidden = true;
    }

    const att = state.attachments[chatId];
    if (att) {
      el.attachPreview.hidden = false;
      el.attachPreviewImg.src = att.src;
      el.attachPreviewName.textContent = att.name;
    } else {
      el.attachPreview.hidden = true;
    }

    el.sendBtn.disabled = !draft.trim() && !att;
  }

  function autoResizeTextarea() {
    el.composerInput.style.height = 'auto';
    el.composerInput.style.height = `${Math.min(el.composerInput.scrollHeight, 140)}px`;
  }

  // ========================================================================
  // Правая панель деталей / делегатов / цели / сеанса
  // ========================================================================

  function renderDetailsPanel() {
    el.detailsPanel.hidden = !state.panelOpen;

    // Затемнение нужно только на мобильном (<720) и планшете (720-1199), на десктопе панель встроена
    el.panelBackdrop.hidden = !(state.panelOpen && !isDesktopViewport());

    document.querySelectorAll('[data-panel-tab]').forEach(btn => {
      const isAct = btn.dataset.panelTab === state.panelTab;
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
    });

    if (!state.panelOpen) return;

    const chat = getActiveChat();
    const model = findModelById(chat.modelId);

    if (state.panelTab === 'delegates') {
      if (chat.delegates.length === 0) {
        el.detailsBody.innerHTML = `
          <div class="panel-card">
            <div class="panel-card__title">Активных делегатов нет</div>
            <div class="panel-card__sub">Когда агент запустит фонового помощника, его статус, длительность и результат появятся здесь без засорения основной ленты.</div>
          </div>
        `;
        return;
      }

      el.detailsBody.innerHTML = chat.delegates.map(d => {
        const expanded = !!state.expandedDelegates[d.id];
        const statusLabel = d.status === 'running' ? 'В работе' : d.status === 'done' ? 'Готов' : 'Ошибка';
        const statusCls = d.status === 'running' ? 'status-tag--running' : d.status === 'done' ? 'status-tag--ready' : 'status-tag--error';

        return `
          <div class="panel-card">
            <div class="panel-card__head">
              <div>
                <div class="panel-card__title">${escapeHtml(d.name)}</div>
                <div class="panel-card__sub">${escapeHtml(d.role)} · ${escapeHtml(d.duration)}</div>
              </div>
              <span class="status-tag ${statusCls}">${statusLabel}</span>
            </div>
            <div style="font-size:13.5px; color: var(--text-secondary);">${escapeHtml(d.summary)}</div>
            ${expanded ? `<div class="delegate-details">${escapeHtml(d.details)}</div>` : ''}
            <div class="panel-actions">
              <button type="button" class="text-btn" data-toggle-delegate="${escapeHtml(d.id)}">
                ${expanded ? 'Скрыть детали' : 'Показать детали'}
              </button>
            </div>
          </div>
        `;
      }).join('');
      return;
    }

    if (state.panelTab === 'goal') {
      const g = chat.goal || { state: 'none', title: '', criteria: '' };
      if (g.state === 'none') {
        el.detailsBody.innerHTML = `
          <div class="panel-card">
            <div class="panel-card__title">Цель /goal не задана</div>
            <div class="panel-card__sub">Можно зафиксировать долгосрочную цель, чтобы агент продолжал работу после сна и перезагрузки.</div>
            <div class="panel-actions">
              <button type="button" class="btn-primary" data-goal-action="create">Создать тестовую цель</button>
            </div>
          </div>
        `;
        return;
      }

      const isActive = g.state === 'active';
      el.detailsBody.innerHTML = `
        <div class="panel-card">
          <div class="panel-card__head">
            <div class="panel-card__title">Карточка /goal</div>
            <span class="status-tag ${isActive ? 'status-tag--running' : 'status-tag--goal'}">
              ${isActive ? 'Активна' : 'На паузе'}
            </span>
          </div>
          <div style="font-size:14px; font-weight:500;">${escapeHtml(g.title)}</div>
          <div class="panel-card__sub">${escapeHtml(g.criteria)}</div>
          <div class="panel-actions">
            ${isActive
              ? '<button type="button" class="btn-secondary" data-goal-action="pause">Пауза</button>'
              : '<button type="button" class="btn-primary" data-goal-action="resume">Возобновить</button>'
            }
            <button type="button" class="btn-secondary" data-goal-action="clear">Снять цель</button>
          </div>
        </div>
      `;
      return;
    }

    // Вкладка «Сеанс» (диагностика + переключение офлайн / сон)
    el.detailsBody.innerHTML = `
      <div class="panel-card">
        <div class="panel-card__title">Параметры сеанса</div>
        <div class="kv-list">
          <div class="kv-row"><span class="kv-row__k">ID чата</span><span class="kv-row__v mono-num">${escapeHtml(chat.sessionId)}</span></div>
          <div class="kv-row"><span class="kv-row__k">Драйвер</span><span class="kv-row__v">${escapeHtml(model.driver)}</span></div>
          <div class="kv-row"><span class="kv-row__k">Профиль</span><span class="kv-row__v">${escapeHtml(model.profile)}</span></div>
          <div class="kv-row"><span class="kv-row__k">Каталог</span><span class="kv-row__v">${escapeHtml(chat.cwd)}</span></div>
          <div class="kv-row"><span class="kv-row__k">Авто-сон</span><span class="kv-row__v">5 мин простоя</span></div>
        </div>
      </div>
      <div class="panel-card">
        <div class="panel-card__title">Проверка состояний прототипа</div>
        <div class="panel-card__sub">Быстрые переключатели для приёмки по дизайн-брифу:</div>
        <div class="panel-actions">
          <button type="button" class="btn-secondary" data-diag-action="toggle-offline">
            ${state.offline ? 'Выйти из офлайна' : 'Имитировать офлайн'}
          </button>
          <button type="button" class="btn-secondary" data-diag-action="simulate-wake">
            Проверить пробуждение
          </button>
        </div>
      </div>
    `;
  }

  // ========================================================================
  // Поповер контекста и диалог модели
  // ========================================================================

  function renderContextPopover() {
    const chat = getActiveChat();
    const ctx = chat.context;

    if (ctx.used === null || ctx.limit === null) {
      el.contextPopoverBody.innerHTML = `
        <div style="font-weight:600;">Нет данных телеметрии</div>
        <div style="color:var(--text-secondary);">Движок ещё не прислал свежий счётчик токенов для этого сеанса. Кнопка остаётся доступной для ручного сжатия.</div>
        <button type="button" class="btn-secondary" data-compact-action="true">Сжать контекст</button>
      `;
      return;
    }

    const pct = Math.min(100, Math.round((ctx.used / ctx.limit) * 100));
    el.contextPopoverBody.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:baseline;">
        <strong class="mono-num">${formatTokens(ctx.used)} / ${formatTokens(ctx.limit)}</strong>
        <span class="mono-num" style="color:var(--accent); font-weight:700;">${pct}%</span>
      </div>
      <div class="context-meter"><div class="context-meter__bar" style="width:${pct}%"></div></div>
      <div class="kv-list" style="margin-top:4px;">
        <div class="kv-row"><span class="kv-row__k">Источник</span><span class="kv-row__v">${escapeHtml(ctx.source)}</span></div>
        <div class="kv-row"><span class="kv-row__k">Свежесть</span><span class="kv-row__v">${escapeHtml(ctx.updatedAgo)}</span></div>
      </div>
      <button type="button" class="btn-primary" style="margin-top:6px;" data-compact-action="true">Сжать контекст</button>
    `;
  }

  function openContextPopover() {
    renderContextPopover();
    el.contextPopover.hidden = false;
    el.contextRingBtn.setAttribute('aria-expanded', 'true');

    const rect = el.contextRingBtn.getBoundingClientRect();
    const popW = el.contextPopover.offsetWidth || 300;
    const popH = el.contextPopover.offsetHeight || 190;
    const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.left));
    const top = Math.max(12, rect.top - popH - 10);
    el.contextPopover.style.left = `${left}px`;
    el.contextPopover.style.top = `${top}px`;
  }

  function closeContextPopover() {
    el.contextPopover.hidden = true;
    el.contextRingBtn.setAttribute('aria-expanded', 'false');
  }

  function renderModelDialog() {
    const chat = getActiveChat();
    const activeModel = findModelById(chat.modelId);
    el.modelDialogSub.textContent = `Сейчас: ${activeModel.model} (${activeModel.profile})`;

    el.effortSelector.querySelectorAll('[data-effort]').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.effort === chat.effort);
    });

    el.modelGroups.innerHTML = ENGINE_GROUPS.map(group => `
      <section class="engine-group">
        <div class="engine-group__head">
          <span class="engine-group__name">${escapeHtml(group.engine)}</span>
          <span class="engine-group__updated">${escapeHtml(group.updated)}</span>
        </div>
        ${group.items.map(item => `
          <button type="button" class="account-card ${item.id === chat.modelId ? 'is-selected' : ''}" data-select-model="${escapeHtml(item.id)}">
            <div class="account-card__top">
              <span class="account-card__model">${escapeHtml(item.model)}</span>
              <span class="account-card__profile">${escapeHtml(item.profile)}</span>
            </div>
            <div class="quota-bar">
              <div class="quota-bar__fill ${item.warn ? 'quota-bar__fill--warn' : ''}" style="width:${item.quotaPct}%"></div>
            </div>
            <div class="account-card__quota-text">
              <span>${escapeHtml(item.quotaText)}</span>
              <span>${item.id === chat.modelId ? 'Выбрано' : 'Применить'}</span>
            </div>
          </button>
        `).join('')}
      </section>
    `).join('');
  }

  function openModelDialog() {
    closeContextPopover();
    renderModelDialog();
    el.modelBackdrop.hidden = false;
    el.modelDialog.hidden = false;
    el.modelTriggerBtn.setAttribute('aria-expanded', 'true');
  }

  function closeModelDialog() {
    el.modelBackdrop.hidden = true;
    el.modelDialog.hidden = true;
    el.modelTriggerBtn.setAttribute('aria-expanded', 'false');
    el.modelTriggerBtn.focus();
  }

  // ========================================================================
  // Drawer (мобильный <720px) и Правая панель
  // ========================================================================

  function setDrawerOpen(open) {
    state.drawerOpen = open;
    el.sidebar.classList.toggle('is-open', open);
    el.drawerBackdrop.hidden = !(open && isMobileViewport());
  }

  function setPanelOpen(open, tab) {
    state.panelOpen = open;
    if (tab) state.panelTab = tab;
    renderHeader();
    renderDetailsPanel();
    if (!open) {
      el.panelToggleBtn.focus();
    }
  }

  // ========================================================================
  // Выбор чата, пробуждение спящего чата, сохранение позиции при ресайзе
  // ========================================================================

  function captureVisibleMessageAnchor() {
    const msgs = el.feedInner.querySelectorAll('[data-msg-id]');
    if (!msgs.length) return;
    const containerTop = el.feedContainer.getBoundingClientRect().top;
    let bestId = null;
    let bestDist = Infinity;
    msgs.forEach(node => {
      const dist = Math.abs(node.getBoundingClientRect().top - containerTop);
      if (dist < bestDist) {
        bestDist = dist;
        bestId = node.dataset.msgId;
      }
    });
    if (bestId) {
      state.scrollAnchors[state.activeChatId] = bestId;
    }
  }

  function restoreVisibleMessageAnchor() {
    const targetId = state.scrollAnchors[state.activeChatId];
    if (!targetId) return;
    const node = document.getElementById(`msg-${targetId}`);
    if (node) {
      node.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
  }

  function wakeSleepingChat(chat) {
    if (state.wakingChatId === chat.id) return;
    state.wakingChatId = chat.id;
    renderBanners();
    setTimeout(() => {
      if (chat.status === 'asleep') {
        chat.status = 'ready';
        chat.statusText = 'Готов · проснулся за 1.2 с';
      }
      if (state.wakingChatId === chat.id) {
        state.wakingChatId = null;
      }
      renderChatList();
      renderHeader();
      renderBanners();
      showToast(`Чат «${chat.title}» восстановлен (1.2 с)`);
    }, 1200);
  }

  function selectChat(chatId) {
    captureVisibleMessageAnchor();
    state.activeChatId = chatId;
    const chat = getActiveChat();
    chat.unread = 0;

    if (isMobileViewport()) {
      setDrawerOpen(false);
    }

    renderAll();

    if (chat.status === 'asleep') {
      wakeSleepingChat(chat);
    }

    // Прокрутка к последнему сообщению, если якоря ещё нет
    if (state.scrollAnchors[chatId]) {
      restoreVisibleMessageAnchor();
    } else {
      el.feedContainer.scrollTop = el.feedContainer.scrollHeight;
    }
  }

  // ========================================================================
  // Отправка сообщения и имитация квитанции + короткого ответа
  // ========================================================================

  function sendMessage() {
    const chat = getActiveChat();
    const text = (state.drafts[chat.id] || '').trim();
    const attachment = state.attachments[chat.id] || null;
    if (!text && !attachment) return;

    const quote = state.quotes[chat.id] || null;
    const msgId = `m-${Date.now()}`;
    const now = new Date();
    const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    const newMsg = {
      id: msgId,
      day: 'Сегодня',
      role: 'user',
      author: 'Вы',
      time: timeStr,
      text,
      quote,
      image: attachment ? { src: attachment.src, caption: `${attachment.name} · локальный кэш` } : null,
      receipt: { kind: 'queued', label: 'В очереди' }
    };

    chat.messages.push(newMsg);
    chat.updatedAt = timeStr;

    // Очищаем только черновик/цитату/вложение текущего чата
    delete state.drafts[chat.id];
    delete state.quotes[chat.id];
    delete state.attachments[chat.id];
    saveDrafts();

    // Команда /goal создаёт активную цель
    if (text.startsWith('/goal ')) {
      chat.goal = {
        state: 'active',
        title: text.replace(/^\/goal\s+/, ''),
        criteria: 'Отслеживается автоматически до подтверждения результата.'
      };
    }

    if (chat.status === 'asleep') {
      wakeSleepingChat(chat);
    }

    renderAll();
    el.feedContainer.scrollTop = el.feedContainer.scrollHeight;

    // Жизненный цикл квитанции: В очереди → Получено движком → Доставлено + ответ
    setTimeout(() => {
      newMsg.receipt = { kind: 'received', label: 'Получено движком' };
      chat.status = 'running';
      chat.statusText = 'Работает · шаг 1/3';
      chat.progress = { active: true, action: 'Обрабатываю запрос и сверяю контекст', step: 1, total: 3, elapsedSec: 1 };
      renderAll();
    }, 450);

    setTimeout(() => {
      newMsg.receipt = { kind: 'delivered', label: 'Доставлено' };
      chat.progress = { active: true, action: 'Формирую ответ', step: 2, total: 3, elapsedSec: 2 };
      renderAll();
    }, 1150);

    setTimeout(() => {
      const model = findModelById(chat.modelId);
      const replyText = attachment && !text
        ? 'Изображение получено из локального кэша без подписи. На графике видно снижение RSS до 68 МиБ и 9 спящих чатов.'
        : 'Принял задачу! Квитанция подтверждена, шаг выполнен, результат зафиксирован в журнале сеанса.';

      chat.messages.push({
        id: `m-rep-${Date.now()}`,
        day: 'Сегодня',
        role: 'assistant',
        author: `Агент · ${model.short}`,
        time: timeStr,
        text: replyText
      });

      chat.progress.active = false;
      chat.status = chat.goal && chat.goal.state === 'active' ? 'goal' : 'ready';
      chat.statusText = chat.goal && chat.goal.state === 'active' ? 'Цель активна' : 'Готов';
      if (chat.context.used !== null) {
        chat.context.used += 1800;
        chat.context.updatedAgo = 'только что';
      }
      renderAll();
      el.feedContainer.scrollTop = el.feedContainer.scrollHeight;
    }, 2300);
  }

  // ========================================================================
  // Общий рендер
  // ========================================================================

  function renderAll() {
    renderChatList();
    renderHeader();
    renderBanners();
    renderFeed();
    renderLiveProgress();
    renderContextRing();
    renderComposerState();
    renderDetailsPanel();
  }

  // ========================================================================
  // Обработчики событий
  // ========================================================================

  // Выбор чата
  el.chatList.addEventListener('click', e => {
    const item = e.target.closest('[data-chat-id]');
    if (!item) return;
    selectChat(item.dataset.chatId);
  });

  // Поиск и фильтры
  el.chatSearch.addEventListener('input', e => {
    state.search = e.target.value;
    renderChatList();
  });

  el.chatFilters.addEventListener('click', e => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    state.filter = btn.dataset.filter;
    el.chatFilters.querySelectorAll('[data-filter]').forEach(b => {
      const active = b === btn;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-selected', String(active));
    });
    renderChatList();
  });

  // Тема
  document.querySelectorAll('[data-theme-set]').forEach(btn => {
    btn.addEventListener('click', () => applyTheme(btn.dataset.themeSet));
  });
  el.quickThemeBtn.addEventListener('click', cycleTheme);

  // Drawer на мобильном (кнопка «Чаты» внизу + кнопка «Назад» в шапке + свайп)
  el.thumbChatsBtn.addEventListener('click', () => setDrawerOpen(true));
  el.headerBackBtn.addEventListener('click', () => setDrawerOpen(true));
  el.closeDrawerBtn.addEventListener('click', () => setDrawerOpen(false));
  el.drawerBackdrop.addEventListener('click', () => setDrawerOpen(false));

  // Свайп вправо для открытия списка чатов на мобильном
  let touchStartX = 0;
  let touchStartY = 0;
  el.feedContainer.addEventListener('touchstart', e => {
    if (!isMobileViewport() || e.touches.length !== 1) return;
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
  }, { passive: true });

  el.feedContainer.addEventListener('touchend', e => {
    if (!isMobileViewport() || !e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    const dy = Math.abs(e.changedTouches[0].clientY - touchStartY);
    if (dx > 64 && dy < 40 && touchStartX < 120) {
      setDrawerOpen(true);
    }
  }, { passive: true });

  // Правая панель деталей / делегатов / цели
  el.panelToggleBtn.addEventListener('click', () => setPanelOpen(!state.panelOpen));
  el.headerGoalChip.addEventListener('click', () => setPanelOpen(true, 'goal'));
  el.closePanelBtn.addEventListener('click', () => setPanelOpen(false));
  el.panelBackdrop.addEventListener('click', () => setPanelOpen(false));

  document.querySelectorAll('[data-panel-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.panelTab = btn.dataset.panelTab;
      renderDetailsPanel();
    });
  });

  // Действия внутри правой панели
  el.detailsBody.addEventListener('click', e => {
    const chat = getActiveChat();

    const toggleDel = e.target.closest('[data-toggle-delegate]');
    if (toggleDel) {
      const id = toggleDel.dataset.toggleDelegate;
      state.expandedDelegates[id] = !state.expandedDelegates[id];
      renderDetailsPanel();
      return;
    }

    const goalBtn = e.target.closest('[data-goal-action]');
    if (goalBtn) {
      const act = goalBtn.dataset.goalAction;
      if (act === 'create') {
        chat.goal = { state: 'active', title: 'Довести проверку до зелёного результата', criteria: 'Все проверки пройдены и подтверждены.' };
        showToast('Цель /goal активирована');
      } else if (act === 'pause') {
        chat.goal.state = 'paused';
        showToast('Цель поставлена на паузу');
      } else if (act === 'resume') {
        chat.goal.state = 'active';
        showToast('Цель возобновлена');
      } else if (act === 'clear') {
        chat.goal = { state: 'none', title: '', criteria: '' };
        showToast('Цель снята');
      }
      renderHeader();
      renderDetailsPanel();
      return;
    }

    const diagBtn = e.target.closest('[data-diag-action]');
    if (diagBtn) {
      const act = diagBtn.dataset.diagAction;
      if (act === 'toggle-offline') {
        state.offline = !state.offline;
        renderBanners();
        renderDetailsPanel();
      } else if (act === 'simulate-wake') {
        chat.status = 'asleep';
        wakeSleepingChat(chat);
      }
    }
  });

  // Баннеры (восстановление после обрыва / переподключение)
  el.statusBanners.addEventListener('click', e => {
    const btn = e.target.closest('[data-banner-action]');
    if (!btn) return;
    const act = btn.dataset.bannerAction;
    if (act === 'reconnect') {
      state.offline = false;
      renderBanners();
      renderDetailsPanel();
      showToast('Соединение восстановлено, пропущенные события синхронизированы');
    } else if (act === 'recover') {
      const chat = getActiveChat();
      chat.status = 'ready';
      chat.statusText = 'Готов · сеанс восстановлен';
      chat.errorBanner = null;
      renderChatList();
      renderHeader();
      renderBanners();
      showToast('Сеанс agy восстановлен с тем же ID');
    }
  });

  // Клики по элементам ленты: цитаты, повтор доставки, лайтбокс, копирование, разрешения CLI, быстрые подсказки
  el.feedInner.addEventListener('click', e => {
    const chat = getActiveChat();

    const jumpBtn = e.target.closest('[data-jump-to]');
    if (jumpBtn) {
      const target = document.getElementById(`msg-${jumpBtn.dataset.jumpTo}`);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.add('is-highlighted');
        setTimeout(() => target.classList.remove('is-highlighted'), 1600);
      }
      return;
    }

    const quoteBtn = e.target.closest('[data-quote-msg]');
    if (quoteBtn) {
      const msg = chat.messages.find(m => m.id === quoteBtn.dataset.quoteMsg);
      if (msg) {
        state.quotes[chat.id] = {
          targetId: msg.id,
          author: msg.author,
          text: msg.text || (msg.image ? msg.image.caption : 'Сообщение')
        };
        renderComposerState();
        el.composerInput.focus();
      }
      return;
    }

    const copyBtn = e.target.closest('[data-copy-msg]');
    if (copyBtn) {
      const msg = chat.messages.find(m => m.id === copyBtn.dataset.copyMsg);
      if (msg && navigator.clipboard) {
        navigator.clipboard.writeText(msg.text || '').catch(() => {});
      }
      showToast('Текст сообщения скопирован');
      return;
    }

    const copyCodeBtn = e.target.closest('[data-copy-code]');
    if (copyCodeBtn) {
      const msg = chat.messages.find(m => m.id === copyCodeBtn.dataset.copyCode);
      if (msg && msg.code && navigator.clipboard) {
        navigator.clipboard.writeText(msg.code.content).catch(() => {});
      }
      showToast('Фрагмент кода скопирован');
      return;
    }

    const retryBtn = e.target.closest('[data-retry-msg]');
    if (retryBtn) {
      const msg = chat.messages.find(m => m.id === retryBtn.dataset.retryMsg);
      if (msg) {
        msg.receipt = { kind: 'queued', label: 'В очереди' };
        renderFeed();
        setTimeout(() => {
          msg.receipt = { kind: 'delivered', label: 'Доставлено' };
          renderFeed();
          showToast('Повторная отправка подтверждена');
        }, 700);
      }
      return;
    }

    const lbBtn = e.target.closest('[data-open-lightbox]');
    if (lbBtn) {
      const msg = chat.messages.find(m => m.id === lbBtn.dataset.openLightbox);
      if (msg && msg.image) {
        el.lightboxImg.src = msg.image.src;
        el.lightboxCaption.textContent = msg.image.caption;
        el.lightbox.hidden = false;
      }
      return;
    }

    const approvalBtn = e.target.closest('[data-approval-decision]');
    if (approvalBtn && chat.approval) {
      const allowed = approvalBtn.dataset.approvalDecision === 'allow';
      chat.approval.pending = false;
      chat.messages.push({
        id: `m-app-${Date.now()}`,
        day: 'Сегодня',
        role: 'assistant',
        author: 'CLI · Подтверждение',
        time: '02:39',
        text: allowed
          ? 'Разрешение получено. Индекс idx_invoices_org_created успешно создан без блокировки записей.'
          : 'Выполнение команды отклонено пользователем. Сеанс ждёт дальнейших указаний.'
      });
      renderFeed();
      el.feedContainer.scrollTop = el.feedContainer.scrollHeight;
      showToast(allowed ? 'Команда разрешена' : 'Команда отклонена');
      return;
    }

    const quickPrompt = e.target.closest('[data-quick-prompt]');
    if (quickPrompt) {
      state.drafts[chat.id] = quickPrompt.dataset.quickPrompt;
      saveDrafts();
      renderComposerState();
      el.composerInput.focus();
    }
  });

  // Лайтбокс
  el.closeLightboxBtn.addEventListener('click', () => { el.lightbox.hidden = true; });
  el.lightbox.addEventListener('click', e => {
    if (e.target === el.lightbox || e.target.classList.contains('lightbox__stage')) {
      el.lightbox.hidden = true;
    }
  });

  // Живой прогресс: кнопка «Стоп»
  el.stopTurnBtn.addEventListener('click', () => {
    const chat = getActiveChat();
    if (chat.progress) {
      chat.progress.active = false;
      chat.status = 'ready';
      chat.statusText = 'Ход остановлен';
      renderChatList();
      renderHeader();
      renderLiveProgress();
      showToast('Текущий ход остановлен');
    }
  });

  // Композер: черновики, цитата, вложение, отправка
  el.composerInput.addEventListener('input', () => {
    state.drafts[state.activeChatId] = el.composerInput.value;
    saveDrafts();
    renderComposerState();
    renderChatList();
  });

  el.composerInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  el.sendBtn.addEventListener('click', sendMessage);

  el.clearQuoteBtn.addEventListener('click', () => {
    delete state.quotes[state.activeChatId];
    renderComposerState();
  });

  el.attachBtn.addEventListener('click', () => {
    // Мгновенно прикрепляем превью скриншота (или реальный файл, если зажат Shift)
    if (!state.attachments[state.activeChatId]) {
      state.attachments[state.activeChatId] = {
        src: MOCK_UPLOAD_SVG,
        name: 'metrics-panel.png'
      };
      renderComposerState();
      showToast('Картинка прикреплена — можно отправить даже без текста');
    } else {
      el.fileInput.click();
    }
  });

  el.fileInput.addEventListener('change', () => {
    const file = el.fileInput.files && el.fileInput.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      state.attachments[state.activeChatId] = { src: reader.result, name: file.name };
      renderComposerState();
    };
    reader.readAsDataURL(file);
    el.fileInput.value = '';
  });

  el.clearAttachBtn.addEventListener('click', () => {
    delete state.attachments[state.activeChatId];
    renderComposerState();
  });

  // Кольцо контекста и поповер
  el.contextRingBtn.addEventListener('click', e => {
    e.stopPropagation();
    if (el.contextPopover.hidden) {
      openContextPopover();
    } else {
      closeContextPopover();
    }
  });

  el.closeContextPopover.addEventListener('click', closeContextPopover);

  el.contextPopoverBody.addEventListener('click', e => {
    if (e.target.closest('[data-compact-action]')) {
      const chat = getActiveChat();
      if (chat.context.used !== null) {
        chat.context.used = Math.max(8000, Math.round(chat.context.used * 0.35));
        chat.context.updatedAgo = 'только что (после сжатия)';
      }
      renderContextRing();
      renderContextPopover();
      showToast('Контекст сжат, открыта новая эпоха расчёта');
    }
  });

  // Меню модели, effort и аккаунта
  el.modelTriggerBtn.addEventListener('click', openModelDialog);
  el.closeModelDialog.addEventListener('click', closeModelDialog);
  el.modelBackdrop.addEventListener('click', closeModelDialog);

  el.effortSelector.addEventListener('click', e => {
    const btn = e.target.closest('[data-effort]');
    if (!btn) return;
    const chat = getActiveChat();
    chat.effort = btn.dataset.effort;
    renderHeader();
    renderModelDialog();
    showToast(`Усилие изменено: ${chat.effort}`);
  });

  el.modelGroups.addEventListener('click', e => {
    const card = e.target.closest('[data-select-model]');
    if (!card) return;
    const chat = getActiveChat();
    chat.modelId = card.dataset.selectModel;
    const model = findModelById(chat.modelId);
    renderHeader();
    renderDetailsPanel();
    closeModelDialog();
    showToast(`Выбрано: ${model.model} (${model.engine})`);
  });

  // Опциональная панель предпросмотра для десктопа
  function setPreviewMode(enabled) {
    el.previewBar.hidden = !enabled;
    if (!enabled) {
      setPreviewWidth('auto');
    }
  }

  function setPreviewWidth(width) {
    captureVisibleMessageAnchor();
    el.appStage.classList.remove('has-frame', 'is-preview-390', 'is-preview-800', 'is-preview-1440');
    if (width !== 'auto') {
      el.appStage.classList.add('has-frame', `is-preview-${width}`);
    }
    document.querySelectorAll('[data-preview-width]').forEach(b => {
      b.classList.toggle('is-active', b.dataset.previewWidth === width);
    });
    renderDetailsPanel();
    requestAnimationFrame(restoreVisibleMessageAnchor);
  }

  document.querySelectorAll('[data-preview-width]').forEach(btn => {
    btn.addEventListener('click', () => setPreviewWidth(btn.dataset.previewWidth));
  });
  el.closePreviewBtn.addEventListener('click', () => setPreviewMode(false));
  el.togglePreviewFromSidebar.addEventListener('click', () => setPreviewMode(el.previewBar.hidden));

  // Глобальный Esc и клик вне поповера
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (!el.lightbox.hidden) { el.lightbox.hidden = true; return; }
      if (!el.modelDialog.hidden) { closeModelDialog(); return; }
      if (!el.contextPopover.hidden) { closeContextPopover(); return; }
      if (state.panelOpen) { setPanelOpen(false); return; }
      if (state.drawerOpen) { setDrawerOpen(false); }
    }
  });

  document.addEventListener('click', e => {
    if (!el.contextPopover.hidden && !el.contextPopover.contains(e.target) && !el.contextRingBtn.contains(e.target)) {
      closeContextPopover();
    }
  });

  // Сохранение позиции ленты и закрытие overlay-backdrop при складывании/раскладывании окна
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    captureVisibleMessageAnchor();
    if (!isMobileViewport() && state.drawerOpen) {
      setDrawerOpen(false);
    }
    renderDetailsPanel();
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(restoreVisibleMessageAnchor, 80);
  });

  // Тикающий таймер живого прогресса
  setInterval(() => {
    let updated = false;
    for (const chat of state.chats) {
      if (chat.progress && chat.progress.active) {
        chat.progress.elapsedSec += 1;
        if (chat.id === state.activeChatId) updated = true;
      }
    }
    if (updated) {
      const active = getActiveChat();
      el.progressTimer.textContent = formatDuration(active.progress.elapsedSec);
    }
  }, 1000);

  // ========================================================================
  // Инициализация из localStorage и URL-параметров
  // ========================================================================

  function init() {
    const params = new URLSearchParams(window.location.search);

    let initialTheme = 'auto';
    try {
      const saved = localStorage.getItem('cockpit_lite_theme_v1');
      if (saved === 'light' || saved === 'dark' || saved === 'auto') initialTheme = saved;
    } catch {
      // ignore
    }
    if (params.get('theme') === 'light' || params.get('theme') === 'dark' || params.get('theme') === 'auto') {
      initialTheme = params.get('theme');
    }
    applyTheme(initialTheme);

    if (params.get('preview') === '1') {
      setPreviewMode(true);
    }

    if (params.get('chat') && state.chats.some(c => c.id === params.get('chat'))) {
      state.activeChatId = params.get('chat');
    }

    if (params.get('panel') === '1') {
      state.panelOpen = true;
    }

    renderAll();

    if (params.get('drawer') === '1' && isMobileViewport()) {
      setDrawerOpen(true);
    }

    // Прокручиваем ленту к последним сообщениям, чтобы сразу видеть диалог и квитанции
    requestAnimationFrame(() => {
      el.feedContainer.scrollTop = el.feedContainer.scrollHeight;
    });
  }

  init();
})();
