(() => {
  "use strict";

  const DRAFT_STORAGE_PREFIX = "trainer-universum:draft:v1";
  const THEME_KEY = "trainer-universum:theme";
  const appConfig = window.UNIVERSUM_CONFIG || {};
  const catalogSlug = appConfig.catalogSlug || "universum";
  const catalogStorageMode =
    appConfig.catalogStorageMode === "rows" ? "rows" : "document";
  const STOP_WORDS = new Set([
    "и",
    "в",
    "на",
    "по",
    "с",
    "для",
    "the",
    "a",
    "of",
  ]);
  const STEM_SUFFIXES = ["ами", "ов", "ые", "ая", "ое", "ий", "ать", "ить"];
  const MATERIAL_TYPES = [
    "workbook",
    "presentation",
    "scenario",
    "manual",
    "game_cards",
    "other",
  ];
  const MATERIAL_TYPE_META = {
    workbook: { label: "Рабочая тетрадь", icon: "📘" },
    presentation: { label: "Презентация", icon: "📊" },
    scenario: { label: "Сценарий", icon: "📝" },
    manual: { label: "Методичка", icon: "📖" },
    game_cards: { label: "Игровые карточки", icon: "🃏" },
    other: { label: "Другое", icon: "📎" },
  };

  const state = {
    data: null,
    supabase: null,
    catalogRevision: null,
    programRevisions: new Map(),
    groupRevisions: new Map(),
    catalogAvailable: false,
    mode: "all",
    searchQuery: "",
    smartQuery: "",
    filters: {
      groupId: "",
      materialTypes: new Set(),
      audienceLevels: new Set(),
      duration: "",
      formats: new Set(),
    },
    tfidfIndex: null,
    editingProgramId: null,
    editDraft: null,
    editDirty: false,
    lastFocusedElement: null,
  };

  const dom = {};

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(message, type = "info") {
    if (!dom.toastContainer) return;
    const toast = document.createElement("div");
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    dom.toastContainer.appendChild(toast);
    window.setTimeout(() => {
      toast.remove();
    }, 3600);
  }

  function debounce(fn, delay) {
    let timer = null;
    return (...args) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => fn(...args), delay);
    };
  }

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function getTodayIsoDate() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function generateId(prefix) {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  // === Data layer ===
  function validateDuration(duration) {
    if (
      !duration ||
      typeof duration !== "object" ||
      Array.isArray(duration) ||
      Object.keys(duration).some(
        (field) => !["total_hours", "days"].includes(field),
      ) ||
      !["total_hours", "days"].some((field) => duration[field] !== undefined)
    ) {
      return "ожидаются total_hours и/или days";
    }
    for (const field of ["total_hours", "days"]) {
      if (
        duration[field] !== undefined &&
        (!Number.isFinite(Number(duration[field])) ||
          Number(duration[field]) <= 0)
      ) {
        return `поле ${field} должно быть положительным числом`;
      }
    }
    return null;
  }

  function validateDataSchema(data) {
    if (!data || typeof data !== "object") {
      return {
        valid: false,
        error: "Некорректная структура JSON: ожидается объект.",
      };
    }
    if (!Array.isArray(data.groups)) {
      return {
        valid: false,
        error: "Отсутствует или некорректен массив groups.",
      };
    }
    if (!Array.isArray(data.programs)) {
      return {
        valid: false,
        error: "Отсутствует или некорректен массив programs.",
      };
    }
    const groupIds = new Set(
      data.groups.filter((g) => g && typeof g.id === "string").map((g) => g.id),
    );
    const programIds = new Set();
    const materialIds = new Set();
    for (let i = 0; i < data.programs.length; i += 1) {
      const p = data.programs[i];
      if (!p || typeof p !== "object") {
        return {
          valid: false,
          error: `Программа #${i + 1} имеет неверный формат.`,
        };
      }
      if (!p.id || typeof p.id !== "string") {
        return {
          valid: false,
          error: `У программы #${i + 1} отсутствует строковый id.`,
        };
      }
      if (!p.title || typeof p.title !== "string") {
        return {
          valid: false,
          error: `У программы "${p.id}" отсутствует строковый title.`,
        };
      }
      for (const field of ["program_manager", "lead_methodologist"]) {
        if (p[field] !== undefined && typeof p[field] !== "string") {
          return {
            valid: false,
            error: `У программы "${p.title}" поле ${field} должно быть строкой.`,
          };
        }
      }
      if (!Array.isArray(p.materials)) {
        return {
          valid: false,
          error: `У программы "${p.title}" поле materials должно быть массивом.`,
        };
      }
      if (programIds.has(p.id)) {
        return {
          valid: false,
          error: `Повторяющийся id программы: "${p.id}".`,
        };
      }
      programIds.add(p.id);
      if (p.group_id && !groupIds.has(p.group_id)) {
        return {
          valid: false,
          error: `У программы "${p.title}" неизвестная группа "${p.group_id}".`,
        };
      }
      if (p.duration !== undefined) {
        const durationError = validateDuration(p.duration);
        if (durationError) {
          return {
            valid: false,
            error: `У программы "${p.title}" некорректная длительность: ${durationError}.`,
          };
        }
      }
      if (p.tags && typeof p.tags !== "object") {
        return {
          valid: false,
          error: `У программы "${p.title}" поле tags должно быть объектом.`,
        };
      }
      if (p.content && typeof p.content !== "object") {
        return {
          valid: false,
          error: `У программы "${p.title}" поле content должно быть объектом.`,
        };
      }
      for (let mIndex = 0; mIndex < p.materials.length; mIndex += 1) {
        const m = p.materials[mIndex];
        if (!m || typeof m !== "object") {
          return {
            valid: false,
            error: `У программы "${p.title}" некорректный материал #${mIndex + 1}.`,
          };
        }
        if (!m.id || typeof m.id !== "string") {
          return {
            valid: false,
            error: `У материала #${mIndex + 1} программы "${p.title}" отсутствует id.`,
          };
        }
        if (materialIds.has(m.id)) {
          return {
            valid: false,
            error: `Повторяющийся id материала: "${m.id}".`,
          };
        }
        materialIds.add(m.id);
      }
    }
    return { valid: true };
  }

  function readDefaultData() {
    const el = document.getElementById("default-data");
    if (el && el.textContent) {
      try {
        return JSON.parse(el.textContent);
      } catch (err) {
        console.warn("Не удалось распарсить встроенные DEFAULT_DATA:", err);
      }
    }
    return {
      version: "1.0",
      updated_at: getTodayIsoDate(),
      groups: [],
      programs: [],
    };
  }

  function loadFromLocalStorage() {
    const key = getDraftStorageKey();
    if (!key) return null;
    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        parsed.version !== 1 ||
        !parsed.program ||
        typeof parsed.program !== "object"
      ) {
        return null;
      }
      return parsed;
    } catch (err) {
      console.warn("Ошибка чтения черновика из localStorage:", err);
      return null;
    }
  }

  function getDraftStorageKey() {
    return `${DRAFT_STORAGE_PREFIX}:${catalogSlug}`;
  }

  function clearLocalDraft() {
    const key = getDraftStorageKey();
    if (!key) return;
    try {
      window.localStorage.removeItem(key);
    } catch (err) {
      console.warn("Ошибка удаления черновика из localStorage:", err);
    }
  }

  function setData(newData, revision = null, available = false) {
    state.data = normalizeCatalogData(newData);
    state.catalogRevision = revision;
    state.catalogAvailable = available;
    state.tfidfIndex = null;
    renderFacetControls();
    renderMain();
  }

  function normalizeCatalogData(data) {
    if (!data || !Array.isArray(data.programs)) return data;
    return {
      ...data,
      programs: data.programs.map((program) => ({
        ...program,
        program_manager:
          typeof program.program_manager === "string"
            ? program.program_manager
            : "",
        lead_methodologist:
          typeof program.lead_methodologist === "string"
            ? program.lead_methodologist
            : "",
      })),
    };
  }

  async function loadStaticData() {
    const fallback = readDefaultData();
    try {
      const response = await fetch("./data.json", { cache: "no-store" });
      if (!response.ok) return fallback;
      const remoteData = await response.json();
      const check = validateDataSchema(remoteData);
      if (check.valid) return remoteData;
      console.error("Некорректная структура ./data.json:", check.error);
    } catch (err) {
      console.warn(
        "Не удалось загрузить ./data.json (используются встроенные данные):",
        err,
      );
    }
    return fallback;
  }

  function updateEditControls() {
    const canEdit = state.catalogAvailable;
    dom.addProgramBtn.hidden = !canEdit;
    dom.importJsonLabel.hidden = !canEdit;
    dom.importJsonInput.disabled = !canEdit;
    dom.openJsonTextBtn.hidden = !canEdit;
    renderMain();
  }

  function programFromRow(row) {
    const program = {
      ...(row.extra &&
      typeof row.extra === "object" &&
      !Array.isArray(row.extra)
        ? row.extra
        : {}),
      id: row.id,
      code: row.code || "",
      title: row.title,
      group_id: row.group_id || "",
      target_audience: row.target_audience || "",
      format: row.format || "",
      tags: row.tags || { competencies: [], tools: [], audience_level: [] },
      content: row.content || { summary: "", goals: [], topics: [] },
      materials: Array.isArray(row.materials) ? row.materials : [],
    };
    const duration = {};
    if (row.duration_total_hours !== null) {
      duration.total_hours = Number(row.duration_total_hours);
    }
    if (row.duration_days !== null) {
      duration.days = Number(row.duration_days);
    }
    if (Object.keys(duration).length) program.duration = duration;
    return program;
  }

  async function loadCatalogFromRows(restoreDraft = true) {
    const [groupsResult, programsResult] = await Promise.all([
      state.supabase
        .from("app_catalog_groups")
        .select("id, title, sort_order, extra, revision, updated_at")
        .eq("catalog_slug", catalogSlug)
        .order("sort_order", { ascending: true }),
      state.supabase
        .from("app_catalog_programs")
        .select(
          "id, code, title, group_id, target_audience, duration_total_hours, duration_days, format, tags, content, materials, extra, revision, updated_at",
        )
        .eq("catalog_slug", catalogSlug)
        .order("title", { ascending: true }),
    ]);
    if (groupsResult.error) throw groupsResult.error;
    if (programsResult.error) throw programsResult.error;

    const groups = groupsResult.data || [];
    const programs = programsResult.data || [];
    if (!groups.length && !programs.length) {
      throw new Error(
        "Таблицы нового каталога пусты. Проверьте запуск SQL-миграции для catalog_slug.",
      );
    }
    const latestUpdatedAt = [...groups, ...programs]
      .map((row) => row.updated_at)
      .filter(Boolean)
      .sort()
      .pop();
    const data = {
      version: "1.0",
      updated_at: latestUpdatedAt
        ? new Date(latestUpdatedAt).toISOString().slice(0, 10)
        : getTodayIsoDate(),
      groups: groups.map((group) => ({
        ...(group.extra &&
        typeof group.extra === "object" &&
        !Array.isArray(group.extra)
          ? group.extra
          : {}),
        id: group.id,
        title: group.title,
        order: group.sort_order,
      })),
      programs: programs.map(programFromRow),
    };
    const check = validateDataSchema(data);
    if (!check.valid) {
      throw new Error(
        `В каталоге Supabase некорректные данные: ${check.error}`,
      );
    }

    state.groupRevisions = new Map(
      groups.map((group) => [group.id, Number(group.revision)]),
    );
    state.programRevisions = new Map(
      programs.map((program) => [program.id, Number(program.revision)]),
    );
    setData(data, null, true);
    updateEditControls();
    if (restoreDraft) restoreLocalDraft();
  }

  async function loadCatalogFromSupabase() {
    if (!state.supabase) {
      setData(await loadStaticData(), null, false);
      return;
    }

    if (catalogStorageMode === "rows") {
      try {
        await loadCatalogFromRows();
      } catch (err) {
        console.error("Не удалось загрузить каталог из Supabase:", err);
        const fallback = await loadStaticData();
        setData(fallback, null, false);
        updateEditControls();
        showToast(
          `Не удалось загрузить каталог из Supabase: ${err.message || "ошибка соединения"}`,
          "error",
        );
      }
      return;
    }

    const fallback = await loadStaticData();
    try {
      const { data: row, error } = await state.supabase
        .from("app_catalogs")
        .select("data, revision")
        .eq("slug", catalogSlug)
        .maybeSingle();
      if (error) throw error;

      if (row) {
        const check = validateDataSchema(row.data);
        if (!check.valid) {
          throw new Error(
            `В каталоге Supabase некорректные данные: ${check.error}`,
          );
        }
        setData(row.data, row.revision, true);
        updateEditControls();
        restoreLocalDraft();
        return;
      }

      setData(fallback, null, false);
      updateEditControls();

      const { error: seedError } = await state.supabase
        .from("app_catalogs")
        .upsert(
          {
            slug: catalogSlug,
            title: appConfig.catalogTitle || catalogSlug,
            data: fallback,
          },
          { onConflict: "slug", ignoreDuplicates: true },
        );
      if (seedError) throw seedError;

      const { data: inserted, error: reloadError } = await state.supabase
        .from("app_catalogs")
        .select("data, revision")
        .eq("slug", catalogSlug)
        .single();
      if (reloadError) throw reloadError;
      if (!inserted) throw new Error("Supabase не вернул созданный каталог.");

      setData(inserted.data, inserted.revision, true);
      updateEditControls();
      restoreLocalDraft();
      showToast("Каталог создан в Supabase из data.json.", "success");
    } catch (err) {
      console.error("Не удалось загрузить каталог из Supabase:", err);
      setData(fallback, null, false);
      updateEditControls();
      showToast(
        `Не удалось загрузить каталог из Supabase: ${err.message || "ошибка соединения"}`,
        "error",
      );
    }
  }

  async function saveCatalogToSupabase(nextData) {
    if (!state.supabase) throw new Error("Supabase не настроен.");
    if (catalogStorageMode === "rows") {
      return saveCatalogToRows(nextData);
    }
    if (!state.catalogAvailable || !Number.isInteger(state.catalogRevision)) {
      throw new Error("Каталог не загружен из Supabase; сохранение отменено.");
    }

    const nextRevision = state.catalogRevision + 1;
    const { data: updated, error } = await state.supabase
      .from("app_catalogs")
      .update({
        data: nextData,
        revision: nextRevision,
        updated_at: new Date().toISOString(),
      })
      .eq("slug", catalogSlug)
      .eq("revision", state.catalogRevision)
      .select("data, revision")
      .maybeSingle();
    if (error) throw error;
    if (!updated) {
      throw new Error(
        "Каталог уже изменён другим пользователем. Обновите страницу и повторите изменения.",
      );
    }

    setData(updated.data, updated.revision, true);
    return updated.data;
  }

  function groupToRow(group) {
    return {
      catalog_slug: catalogSlug,
      id: group.id,
      title: group.title,
      sort_order:
        group.order !== undefined &&
        group.order !== null &&
        Number.isInteger(Number(group.order))
          ? Number(group.order)
          : null,
      extra: getExtraFields(group, ["id", "title", "order"]),
    };
  }

  function getExtraFields(value, knownFields) {
    const extra = {};
    for (const [key, item] of Object.entries(value || {})) {
      if (!knownFields.includes(key)) extra[key] = item;
    }
    return extra;
  }

  function programToRow(program) {
    const duration = program.duration || {};
    return {
      catalog_slug: catalogSlug,
      id: program.id,
      code: program.code || "",
      title: program.title,
      group_id: program.group_id || null,
      target_audience: program.target_audience || "",
      duration_total_hours:
        duration.total_hours === undefined
          ? null
          : Number(duration.total_hours),
      duration_days: duration.days === undefined ? null : Number(duration.days),
      format: program.format || "",
      tags: program.tags || { competencies: [], tools: [], audience_level: [] },
      content: program.content || { summary: "", goals: [], topics: [] },
      materials: Array.isArray(program.materials) ? program.materials : [],
      extra: getExtraFields(program, [
        "id",
        "code",
        "title",
        "group_id",
        "target_audience",
        "duration",
        "format",
        "tags",
        "content",
        "materials",
      ]),
    };
  }

  function sameRowData(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  async function saveVersionedRow(table, row, id, revisions, isNew) {
    const updatedAt = new Date().toISOString();
    if (isNew) {
      const { data, error } = await state.supabase
        .from(table)
        .insert({ ...row, revision: 1, updated_at: updatedAt })
        .select("id, revision")
        .maybeSingle();
      if (error) {
        if (error.code === "23505") {
          throw new Error(
            `Запись "${id}" уже создана другим редактором. Обновите каталог.`,
          );
        }
        throw error;
      }
      if (!data)
        throw new Error(`Supabase не вернул созданную запись "${id}".`);
      revisions.set(id, Number(data.revision));
      return;
    }

    const revision = revisions.get(id);
    if (!Number.isInteger(revision)) {
      throw new Error(`Не найдена версия записи "${id}". Обновите каталог.`);
    }
    const { data, error } = await state.supabase
      .from(table)
      .update({ ...row, revision: revision + 1, updated_at: updatedAt })
      .eq("catalog_slug", catalogSlug)
      .eq("id", id)
      .eq("revision", revision)
      .select("id, revision")
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      throw new Error(
        `Запись "${id}" уже изменена другим редактором. Обновите каталог и перенесите свои изменения.`,
      );
    }
    revisions.set(id, Number(data.revision));
  }

  async function deleteVersionedRow(table, id, revisions) {
    const revision = revisions.get(id);
    if (!Number.isInteger(revision)) {
      throw new Error(`Не найдена версия записи "${id}". Обновите каталог.`);
    }
    const { data, error } = await state.supabase
      .from(table)
      .delete()
      .eq("catalog_slug", catalogSlug)
      .eq("id", id)
      .eq("revision", revision)
      .select("id")
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      throw new Error(
        `Запись "${id}" уже изменена другим редактором. Обновите каталог перед удалением.`,
      );
    }
    revisions.delete(id);
  }

  async function saveCatalogToRows(nextData) {
    if (!state.catalogAvailable) {
      throw new Error("Каталог не загружен из Supabase; сохранение отменено.");
    }

    const previousGroups = new Map(
      state.data.groups.map((group) => [group.id, group]),
    );
    const nextGroups = new Map(
      nextData.groups.map((group) => [group.id, group]),
    );
    const previousPrograms = new Map(
      state.data.programs.map((program) => [program.id, program]),
    );
    const nextPrograms = new Map(
      nextData.programs.map((program) => [program.id, program]),
    );
    let completedWrites = 0;

    try {
      for (const group of nextData.groups) {
        const previous = previousGroups.get(group.id);
        const row = groupToRow(group);
        if (previous && sameRowData(groupToRow(previous), row)) continue;
        await saveVersionedRow(
          "app_catalog_groups",
          row,
          group.id,
          state.groupRevisions,
          !previous,
        );
        completedWrites += 1;
      }

      for (const program of nextData.programs) {
        const previous = previousPrograms.get(program.id);
        const row = programToRow(program);
        if (previous && sameRowData(programToRow(previous), row)) continue;
        await saveVersionedRow(
          "app_catalog_programs",
          row,
          program.id,
          state.programRevisions,
          !previous,
        );
        completedWrites += 1;
      }

      for (const program of state.data.programs) {
        if (nextPrograms.has(program.id)) continue;
        await deleteVersionedRow(
          "app_catalog_programs",
          program.id,
          state.programRevisions,
        );
        completedWrites += 1;
      }

      for (const group of state.data.groups) {
        if (nextGroups.has(group.id)) continue;
        await deleteVersionedRow(
          "app_catalog_groups",
          group.id,
          state.groupRevisions,
        );
        completedWrites += 1;
      }
    } catch (err) {
      if (completedWrites > 0) {
        let reloaded = false;
        try {
          await loadCatalogFromRows(false);
          reloaded = true;
        } catch (reloadError) {
          console.error(
            "Не удалось обновить каталог после частичного сохранения:",
            reloadError,
          );
        }
        throw new Error(
          `Сохранена часть изменений (${completedWrites} записей). ${reloaded ? "Каталог перезагружен из базы." : "Не удалось перечитать каталог; обновите страницу перед продолжением."} Проверьте импорт и повторите оставшиеся изменения. ${err.message || ""}`,
        );
      }
      throw err;
    }

    setData(nextData, null, true);
    return nextData;
  }

  async function initData() {
    if (
      !window.supabase ||
      typeof window.supabase.createClient !== "function" ||
      !appConfig.supabaseUrl ||
      !appConfig.supabasePublishableKey
    ) {
      setData(await loadStaticData(), null, false);
      showToast(
        "Supabase не настроен: каталог открыт только для чтения.",
        "error",
      );
      updateEditControls();
      return;
    }

    state.supabase = window.supabase.createClient(
      appConfig.supabaseUrl,
      appConfig.supabasePublishableKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );
    await loadCatalogFromSupabase();
  }

  function splitCsvList(value) {
    const text = String(value || "").trim();
    if (!text) return [];
    return text
      .split("|")
      .map((item) => item.trim())
      .filter(Boolean);
  }

  function parseCsvRows(text) {
    const firstLine = text.split(/\r?\n/, 1)[0] || "";
    const delimiters = [
      { char: ",", count: (firstLine.match(/,/g) || []).length },
      { char: ";", count: (firstLine.match(/;/g) || []).length },
      { char: "\t", count: (firstLine.match(/\t/g) || []).length },
    ].sort((a, b) => b.count - a.count);
    const delimiter = delimiters[0].count > 0 ? delimiters[0].char : ",";
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;

    for (let i = 0; i < text.length; i += 1) {
      const char = text[i];
      if (char === '"') {
        if (quoted && text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = !quoted;
        }
      } else if (char === delimiter && !quoted) {
        row.push(field);
        field = "";
      } else if ((char === "\n" || char === "\r") && !quoted) {
        if (char === "\r" && text[i + 1] === "\n") i += 1;
        row.push(field);
        if (row.some((value) => String(value).trim() !== "")) rows.push(row);
        row = [];
        field = "";
      } else {
        field += char;
      }
    }
    if (quoted) return { valid: false, error: "незакрытая кавычка" };
    row.push(field);
    if (row.some((value) => String(value).trim() !== "")) rows.push(row);
    if (rows.length < 2) {
      return {
        valid: false,
        error: "файл должен содержать заголовок и хотя бы одну строку",
      };
    }
    return { valid: true, rows, delimiter };
  }

  function parseCsvImport(text) {
    const parsed = parseCsvRows(text);
    if (!parsed.valid) return parsed;
    const [headerRow, ...dataRows] = parsed.rows;
    const headers = headerRow.map((header) =>
      String(header)
        .trim()
        .replace(/^\uFEFF/, "")
        .toLowerCase(),
    );
    const required = ["id", "title"];
    for (const name of required) {
      if (!headers.includes(name)) {
        return {
          valid: false,
          error: `отсутствует обязательный столбец "${name}"`,
        };
      }
    }

    const programs = dataRows.map((values, rowIndex) => {
      const row = {};
      headers.forEach((header, index) => {
        row[header] = String(values[index] ?? "").trim();
      });
      const totalHours =
        row.total_hours !== undefined && row.total_hours !== ""
          ? Number(row.total_hours)
          : undefined;
      const days =
        row.days !== undefined && row.days !== ""
          ? Number(row.days)
          : undefined;
      const topics = splitCsvList(row.topics);
      const materials = splitCsvList(row.material_titles).map(
        (title, index) => ({
          id: generateId("mat"),
          type: splitCsvList(row.material_types)[index] || "other",
          title,
          storage_location: splitCsvList(row.material_locations)[index] || "",
          url: splitCsvList(row.material_urls)[index] || "",
          summary: splitCsvList(row.material_summaries)[index] || "",
          key_topics: [],
          exercises: [],
        }),
      );
      const program = {
        id: row.id,
        code: row.code || "",
        title: row.title,
        group_id: row.group_id || "",
        target_audience: row.target_audience || "",
        program_manager: row.program_manager || "",
        lead_methodologist: row.lead_methodologist || "",
        format: row.format || "",
        duration: {},
        tags: {
          competencies: splitCsvList(row.competencies),
          tools: splitCsvList(row.tools),
          audience_level: splitCsvList(row.audience_level),
        },
        content: {
          summary: row.summary || row.description || "",
          goals: splitCsvList(row.goals),
          topics: topics.map((topic, index) => ({
            order: index + 1,
            title: topic,
            keywords: [],
          })),
        },
      };
      if (totalHours !== undefined) program.duration.total_hours = totalHours;
      if (days !== undefined) program.duration.days = days;
      if (Object.keys(program.duration).length === 0) delete program.duration;
      if (materials.length) program.materials = materials;
      return program;
    });
    return { valid: true, programs };
  }

  function validateImportPrograms(programs, incomingGroups = []) {
    if (!Array.isArray(programs) || programs.length === 0) {
      return { valid: false, error: "файл не содержит ни одной программы" };
    }

    const groupIds = new Set([
      ...(state.data.groups || []).map((group) => group.id),
      ...incomingGroups
        .filter((group) => group && typeof group.id === "string")
        .map((group) => group.id),
    ]);
    const ids = new Set();
    for (let i = 0; i < programs.length; i += 1) {
      const p = programs[i];
      if (!p || typeof p !== "object") {
        return {
          valid: false,
          error: `Программа #${i + 1} имеет неверный формат`,
        };
      }
      if (!p.id || typeof p.id !== "string" || !p.id.trim()) {
        return { valid: false, error: `У программы #${i + 1} отсутствует id` };
      }
      if (!p.title || typeof p.title !== "string" || !p.title.trim()) {
        return {
          valid: false,
          error: `У программы "${p.id}" отсутствует название`,
        };
      }
      for (const field of ["program_manager", "lead_methodologist"]) {
        if (p[field] !== undefined && typeof p[field] !== "string") {
          return {
            valid: false,
            error: `У программы "${p.id}" поле ${field} должно быть строкой`,
          };
        }
      }
      if (ids.has(p.id)) {
        return { valid: false, error: `Повторяющийся id программы: "${p.id}"` };
      }
      ids.add(p.id);
      if (p.group_id && !groupIds.has(p.group_id)) {
        return {
          valid: false,
          error: `У программы "${p.title}" неизвестная группа "${p.group_id}"`,
        };
      }
      if (p.duration !== undefined) {
        const durationError = validateDuration(p.duration);
        if (durationError) {
          return {
            valid: false,
            error: `У программы "${p.title}" некорректная длительность: ${durationError}`,
          };
        }
      }
      if (p.tags && typeof p.tags !== "object") {
        return {
          valid: false,
          error: `У программы "${p.title}" некорректное поле tags`,
        };
      }
      if (p.tags) {
        for (const key of ["competencies", "tools", "audience_level"]) {
          if (p.tags[key] !== undefined && !Array.isArray(p.tags[key])) {
            return {
              valid: false,
              error: `У программы "${p.title}" поле tags.${key} должно быть массивом`,
            };
          }
        }
      }
      if (p.content && typeof p.content !== "object") {
        return {
          valid: false,
          error: `У программы "${p.title}" некорректное поле content`,
        };
      }
      if (p.content) {
        if (
          p.content.summary !== undefined &&
          typeof p.content.summary !== "string"
        ) {
          return {
            valid: false,
            error: `У программы "${p.title}" поле content.summary должно быть строкой`,
          };
        }
        if (p.content.goals !== undefined && !Array.isArray(p.content.goals)) {
          return {
            valid: false,
            error: `У программы "${p.title}" поле content.goals должно быть массивом`,
          };
        }
        if (
          p.content.topics !== undefined &&
          !Array.isArray(p.content.topics)
        ) {
          return {
            valid: false,
            error: `У программы "${p.title}" поле content.topics должно быть массивом`,
          };
        }
      }
      if (p.materials !== undefined) {
        if (!Array.isArray(p.materials)) {
          return {
            valid: false,
            error: `У программы "${p.title}" поле materials должно быть массивом`,
          };
        }
        for (let mIndex = 0; mIndex < p.materials.length; mIndex += 1) {
          const m = p.materials[mIndex];
          if (!m || typeof m !== "object") {
            return {
              valid: false,
              error: `У программы "${p.title}" некорректный материал #${mIndex + 1}`,
            };
          }
          if (!m.id) m.id = generateId("mat");
          if (typeof m.id !== "string") {
            return {
              valid: false,
              error: `У материала #${mIndex + 1} программы "${p.title}" некорректный id`,
            };
          }
          if (!m.title || typeof m.title !== "string") {
            return {
              valid: false,
              error: `У материала #${mIndex + 1} программы "${p.title}" отсутствует название`,
            };
          }
          if (m.type !== undefined && typeof m.type !== "string") {
            return {
              valid: false,
              error: `У материала #${mIndex + 1} программы "${p.title}" некорректный тип`,
            };
          }
          if (m.url && !/^https?:\/\//i.test(m.url)) {
            return {
              valid: false,
              error: `У материала #${mIndex + 1} программы "${p.title}" некорректный URL`,
            };
          }
        }
      }
    }
    return { valid: true };
  }

  function mergeImportedData(incomingPrograms, incomingGroups) {
    const merged = deepClone(state.data);
    merged.updated_at = getTodayIsoDate();

    for (const group of incomingGroups) {
      if (!group || typeof group.id !== "string") continue;
      const index = merged.groups.findIndex((item) => item.id === group.id);
      if (index === -1) merged.groups.push(deepClone(group));
      else
        merged.groups[index] = { ...merged.groups[index], ...deepClone(group) };
    }

    for (const incoming of incomingPrograms) {
      const index = merged.programs.findIndex(
        (item) => item.id === incoming.id,
      );
      if (index === -1) {
        const newProgram = {
          id: incoming.id,
          code: incoming.code || "",
          title: incoming.title,
          group_id: incoming.group_id || "",
          target_audience: incoming.target_audience || "",
          program_manager: incoming.program_manager || "",
          lead_methodologist: incoming.lead_methodologist || "",
          format: incoming.format || "",
          tags: incoming.tags || {
            competencies: [],
            tools: [],
            audience_level: [],
          },
          content: incoming.content || { summary: "", goals: [], topics: [] },
          materials: incoming.materials || [],
        };
        if (incoming.duration)
          newProgram.duration = deepClone(incoming.duration);
        merged.programs.push(newProgram);
        continue;
      }
      const existing = merged.programs[index];
      merged.programs[index] = {
        ...existing,
        ...incoming,
        duration: incoming.duration
          ? { ...(existing.duration || {}), ...incoming.duration }
          : existing.duration,
        tags: incoming.tags
          ? { ...(existing.tags || {}), ...incoming.tags }
          : existing.tags,
        content: incoming.content
          ? { ...(existing.content || {}), ...incoming.content }
          : existing.content,
        materials:
          incoming.materials !== undefined
            ? incoming.materials
            : existing.materials,
      };
    }
    return merged;
  }

  function downloadCsvTemplate() {
    const headers = [
      "id",
      "code",
      "title",
      "group_id",
      "target_audience",
      "program_manager",
      "lead_methodologist",
      "total_hours",
      "days",
      "format",
      "summary",
      "goals",
      "topics",
      "competencies",
      "tools",
      "audience_level",
      "material_titles",
      "material_types",
      "material_summaries",
      "material_locations",
      "material_urls",
    ];
    const sample = [
      "prg-example",
      "PRG-NEW-01",
      "Новая программа",
      "grp-thinking",
      "Линейный менеджмент",
      "Иванов Иван",
      "Петрова Анна",
      "8",
      "1",
      "Очно",
      "Краткое описание программы",
      "Первая цель|Вторая цель",
      "Первая тема|Вторая тема",
      "системный анализ|коммуникация",
      "5 Зачем|SBI",
      "линейный менеджмент",
      "Рабочая тетрадь",
      "workbook",
      "Описание материала",
      "Google Drive / Папка",
      "",
    ];
    const escapeCsv = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const csv = [headers, sample]
      .map((row) => row.map(escapeCsv).join(";"))
      .join("\r\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "program-import-template.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  async function importJsonTextValue(text) {
    if (!state.catalogAvailable) {
      showToast("Каталог ещё не загружен из Supabase.", "error");
      return false;
    }
    let parsed;
    try {
      parsed = JSON.parse(String(text).replace(/^\uFEFF/, ""));
    } catch (err) {
      dom.jsonTextError.textContent =
        "Некорректный JSON: проверьте скобки, кавычки и запятые.";
      return false;
    }
    let incomingPrograms;
    let incomingGroups = [];
    if (Array.isArray(parsed)) {
      incomingPrograms = parsed;
    } else if (parsed && Array.isArray(parsed.programs)) {
      incomingPrograms = parsed.programs;
      if (Array.isArray(parsed.groups)) incomingGroups = parsed.groups;
    } else if (parsed && typeof parsed === "object") {
      incomingPrograms = [parsed];
    } else {
      dom.jsonTextError.textContent =
        "Ожидается объект каталога, массив программ или одна программа.";
      return false;
    }
    const check = validateImportPrograms(incomingPrograms, incomingGroups);
    if (!check.valid) {
      dom.jsonTextError.textContent = check.error;
      return false;
    }
    try {
      const merged = mergeImportedData(incomingPrograms, incomingGroups);
      await saveCatalogToSupabase(merged);
      showToast(
        `Импортировано или обновлено программ: ${incomingPrograms.length}`,
        "success",
      );
      return true;
    } catch (err) {
      dom.jsonTextError.textContent =
        err.message || "Не удалось сохранить импорт.";
      return false;
    }
  }

  function handleImportFile(event) {
    if (!state.catalogAvailable) {
      showToast("Каталог ещё не загружен из Supabase.", "error");
      event.target.value = "";
      return;
    }
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const text = String(reader.result).replace(/^\uFEFF/, "");
        const lowerName = file.name.toLowerCase();
        let incomingPrograms;
        let incomingGroups = [];

        if (lowerName.endsWith(".csv")) {
          const parsedCsv = parseCsvImport(text);
          if (!parsedCsv.valid) {
            showToast(`Ошибка CSV: ${parsedCsv.error}`, "error");
            return;
          }
          incomingPrograms = parsedCsv.programs;
        } else {
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch (err) {
            showToast("Ошибка: файл не является валидным JSON.", "error");
            return;
          }

          if (Array.isArray(parsed)) {
            incomingPrograms = parsed;
          } else if (parsed && Array.isArray(parsed.programs)) {
            incomingPrograms = parsed.programs;
            if (Array.isArray(parsed.groups)) incomingGroups = parsed.groups;
          } else if (parsed && typeof parsed === "object") {
            incomingPrograms = [parsed];
          } else {
            showToast(
              "Ошибка JSON: ожидается объект или массив описаний программ.",
              "error",
            );
            return;
          }
        }

        const check = validateImportPrograms(incomingPrograms, incomingGroups);
        if (!check.valid) {
          showToast(`Ошибка валидации: ${check.error}`, "error");
          return;
        }

        const merged = mergeImportedData(incomingPrograms, incomingGroups);
        await saveCatalogToSupabase(merged);
        showToast(
          `Импортировано или обновлено программ: ${incomingPrograms.length}`,
          "success",
        );
      } catch (err) {
        showToast(
          `Ошибка импорта: ${err.message || "не удалось обработать файл"}`,
          "error",
        );
      } finally {
        event.target.value = "";
      }
    };
    reader.onerror = () => {
      showToast("Не удалось прочитать выбранный файл.", "error");
      event.target.value = "";
    };
    reader.readAsText(file, "utf-8");
  }

  function handleExportJson() {
    if (!state.data) return;
    const exportPayload = deepClone(state.data);
    exportPayload.updated_at = getTodayIsoDate();
    const jsonText = JSON.stringify(exportPayload, null, 2);
    const blob = new Blob([jsonText], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "data.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast("Файл data.json сохранён.", "success");
  }

  function escapeWordXml(value) {
    return String(value ?? "")
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function wordParagraph(text, style = "Normal", options = {}) {
    const properties = [
      style ? `<w:pStyle w:val="${style}"/>` : "",
      options.align ? `<w:jc w:val="${options.align}"/>` : "",
      options.bullet ? '<w:ind w:left="360" w:hanging="240"/>' : "",
    ]
      .filter(Boolean)
      .join("");
    const content = options.bullet ? `•  ${text}` : text;
    return `<w:p><w:pPr>${properties}</w:pPr><w:r><w:t xml:space="preserve">${escapeWordXml(content)}</w:t></w:r></w:p>`;
  }

  function wordTableCell(text, isLabel, width) {
    const shade = isLabel ? '<w:shd w:fill="EEF2F7"/>' : "";
    const style = isLabel ? "TableLabel" : "Normal";
    return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${shade}<w:vAlign w:val="center"/></w:tcPr>${wordParagraph(text, style)}</w:tc>`;
  }

  function wordMetadataTable(rows) {
    const tableRows = rows
      .map(
        ([label, value]) => `
      <w:tr>
        ${wordTableCell(label, true, 2200)}
        ${wordTableCell(value || "—", false, 7160)}
      </w:tr>`,
      )
      .join("");
    return `<w:tbl>
      <w:tblPr>
        <w:tblW w:w="9360" w:type="dxa"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:color="D6DEE8"/>
          <w:left w:val="single" w:sz="4" w:color="D6DEE8"/>
          <w:bottom w:val="single" w:sz="4" w:color="D6DEE8"/>
          <w:right w:val="single" w:sz="4" w:color="D6DEE8"/>
          <w:insideH w:val="single" w:sz="4" w:color="D6DEE8"/>
          <w:insideV w:val="single" w:sz="4" w:color="D6DEE8"/>
        </w:tblBorders>
        <w:tblLayout w:type="fixed"/>
      </w:tblPr>
      <w:tblGrid><w:gridCol w:w="2200"/><w:gridCol w:w="7160"/></w:tblGrid>
      ${tableRows}
    </w:tbl>`;
  }

  function wordStylesXml() {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="21"/><w:color w:val="263445"/></w:rPr><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Eyebrow"><w:name w:val="Eyebrow"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:caps/><w:sz w:val="18"/><w:color w:val="3B66C4"/></w:rPr><w:pPr><w:spacing w:after="100"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:sz w:val="36"/><w:color w:val="17365D"/></w:rPr><w:pPr><w:spacing w:after="100" w:line="320" w:lineRule="auto"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:rPr><w:sz w:val="19"/><w:color w:val="637083"/></w:rPr><w:pPr><w:spacing w:after="260"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:rPr><w:b/><w:sz w:val="27"/><w:color w:val="17365D"/></w:rPr><w:pPr><w:keepNext/><w:spacing w:before="300" w:after="120"/><w:pBdr><w:bottom w:val="single" w:sz="8" w:space="5" w:color="3B66C4"/></w:pBdr></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:sz w:val="22"/><w:color w:val="344A63"/></w:rPr><w:pPr><w:keepNext/><w:spacing w:before="150" w:after="50"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Muted"><w:name w:val="Muted"/><w:basedOn w:val="Normal"/><w:rPr><w:sz w:val="18"/><w:color w:val="6B7788"/></w:rPr><w:pPr><w:spacing w:after="100"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="TableLabel"><w:name w:val="Table Label"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:sz w:val="18"/><w:color w:val="526175"/></w:rPr><w:pPr><w:spacing w:after="0"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Footer"><w:name w:val="Footer"/><w:basedOn w:val="Normal"/><w:rPr><w:sz w:val="16"/><w:color w:val="8792A2"/></w:rPr></w:style>
</w:styles>`;
  }

  function makeWordFooterXml() {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:pPr><w:pStyle w:val="Footer"/><w:jc w:val="right"/></w:pPr>
    <w:r><w:t>Тренерский универсам  ·  </w:t></w:r>
    <w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>
  </w:p>
</w:ftr>`;
  }

  function makeProgramDocumentXml(program) {
    const content = program.content || {};
    const tags = program.tags || {};
    const duration = program.duration || {};
    const materials = Array.isArray(program.materials) ? program.materials : [];
    const paragraphs = [
      wordParagraph("ПАСПОРТ ОБУЧАЮЩЕЙ ПРОГРАММЫ", "Eyebrow"),
      wordParagraph(program.title || "Без названия", "Title"),
      wordParagraph(
        [program.code, getGroupTitle(program.group_id)]
          .filter(Boolean)
          .join("  |  "),
        "Subtitle",
      ),
      wordMetadataTable([
        ["Руководитель программы", program.program_manager || ""],
        ["Основной методолог", program.lead_methodologist || ""],
        ["Код программы", program.code || ""],
        ["Группа", getGroupTitle(program.group_id)],
        [
          "Длительность",
          duration.total_hours || duration.days
            ? `${duration.total_hours || "—"} ч · ${duration.days || "—"} дн`
            : "",
        ],
        ["Формат", program.format || ""],
        ["Целевая аудитория", program.target_audience || ""],
      ]),
      wordParagraph("Описание программы", "Heading1"),
      wordParagraph(content.summary || "Описание программы не указано."),
    ];

    const addListSection = (heading, values) => {
      if (!Array.isArray(values) || !values.length) return;
      paragraphs.push(wordParagraph(heading, "Heading1"));
      for (const value of values) {
        if (typeof value === "string" && value.trim()) {
          paragraphs.push(
            wordParagraph(value.trim(), "Normal", { bullet: true }),
          );
        }
      }
    };

    addListSection("Цели программы", content.goals);
    if (Array.isArray(content.topics) && content.topics.length) {
      paragraphs.push(wordParagraph("Содержание программы", "Heading1"));
      content.topics.forEach((topic, index) => {
        if (!topic || typeof topic !== "object") return;
        const order = Number(topic.order) || index + 1;
        paragraphs.push(
          wordParagraph(
            `${String(order).padStart(2, "0")}  ${topic.title || "Тема без названия"}`,
            "Heading2",
          ),
        );
        if (Array.isArray(topic.keywords) && topic.keywords.length) {
          paragraphs.push(
            wordParagraph(
              `Ключевые понятия: ${topic.keywords.join(", ")}`,
              "Muted",
            ),
          );
        }
      });
    }

    addListSection("Компетенции", tags.competencies);
    addListSection("Инструменты", tags.tools);
    addListSection("Уровень аудитории", tags.audience_level);

    paragraphs.push(wordParagraph("Материалы", "Heading1"));
    if (!materials.length) {
      paragraphs.push(wordParagraph("Материалы не указаны.", "Muted"));
    } else {
      materials.forEach((material, index) => {
        if (!material || typeof material !== "object") return;
        const meta =
          MATERIAL_TYPE_META[material.type] || MATERIAL_TYPE_META.other;
        paragraphs.push(
          wordParagraph(
            `${String(index + 1).padStart(2, "0")}  ${material.title || "Без названия"}  ·  ${meta.label}`,
            "Heading2",
          ),
        );
        if (material.summary) paragraphs.push(wordParagraph(material.summary));
        if (material.storage_location) {
          paragraphs.push(
            wordParagraph(
              `Место хранения: ${material.storage_location}`,
              "Muted",
            ),
          );
        }
        if (material.url && /^https?:\/\//i.test(material.url)) {
          paragraphs.push(wordParagraph(`Ссылка: ${material.url}`, "Muted"));
        }
        if (Array.isArray(material.key_topics) && material.key_topics.length) {
          paragraphs.push(
            wordParagraph(
              `Ключевые темы: ${material.key_topics.join(", ")}`,
              "Muted",
            ),
          );
        }
        if (Array.isArray(material.exercises) && material.exercises.length) {
          paragraphs.push(
            wordParagraph(
              `Упражнения: ${material.exercises.join("; ")}`,
              "Muted",
            ),
          );
        }
      });
    }

    paragraphs.push(
      wordParagraph(`Документ подготовлен ${getTodayIsoDate()}`, "Muted", {
        align: "right",
      }),
    );

    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${paragraphs.join("")}
    <w:sectPr>
      <w:footerReference w:type="default" r:id="rId2" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc = (crc >>> 8) ^ ZIP_CRC_TABLE[(crc ^ byte) & 0xff];
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  const ZIP_CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < table.length; n += 1) {
      let value = n;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      table[n] = value >>> 0;
    }
    return table;
  })();

  function concatenateBytes(chunks) {
    const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
    const result = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  }

  function createDocxBlob(program) {
    const encoder = new TextEncoder();
    const timestamp = new Date();
    const dosTime =
      (timestamp.getHours() << 11) |
      (timestamp.getMinutes() << 5) |
      Math.floor(timestamp.getSeconds() / 2);
    const dosDate =
      ((Math.max(1980, timestamp.getFullYear()) - 1980) << 9) |
      ((timestamp.getMonth() + 1) << 5) |
      timestamp.getDate();
    const title = escapeWordXml(program.title || "Программа");
    const createdAt = timestamp.toISOString();
    const files = [
      [
        "[Content_Types].xml",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`,
      ],
      [
        "_rels/.rels",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`,
      ],
      ["word/document.xml", makeProgramDocumentXml(program)],
      ["word/styles.xml", wordStylesXml()],
      ["word/footer1.xml", makeWordFooterXml()],
      [
        "word/_rels/document.xml.rels",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
</Relationships>`,
      ],
      [
        "docProps/core.xml",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${title}</dc:title><dc:creator>Тренерский универсам</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${createdAt}</dcterms:created>
</cp:coreProperties>`,
      ],
      [
        "docProps/app.xml",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Тренерский универсам</Application></Properties>`,
      ],
    ];

    const localParts = [];
    const centralParts = [];
    let localOffset = 0;
    for (const [path, content] of files) {
      const name = encoder.encode(path);
      const data = encoder.encode(content);
      const checksum = crc32(data);
      const localHeader = new Uint8Array(30 + name.length);
      const localView = new DataView(localHeader.buffer);
      localView.setUint32(0, 0x04034b50, true);
      localView.setUint16(4, 20, true);
      localView.setUint16(6, 0x0800, true);
      localView.setUint16(8, 0, true);
      localView.setUint16(10, dosTime, true);
      localView.setUint16(12, dosDate, true);
      localView.setUint32(14, checksum, true);
      localView.setUint32(18, data.length, true);
      localView.setUint32(22, data.length, true);
      localView.setUint16(26, name.length, true);
      localView.setUint16(28, 0, true);
      localHeader.set(name, 30);
      localParts.push(localHeader, data);

      const centralHeader = new Uint8Array(46 + name.length);
      const centralView = new DataView(centralHeader.buffer);
      centralView.setUint32(0, 0x02014b50, true);
      centralView.setUint16(4, 20, true);
      centralView.setUint16(6, 20, true);
      centralView.setUint16(8, 0x0800, true);
      centralView.setUint16(10, 0, true);
      centralView.setUint16(12, dosTime, true);
      centralView.setUint16(14, dosDate, true);
      centralView.setUint32(16, checksum, true);
      centralView.setUint32(20, data.length, true);
      centralView.setUint32(24, data.length, true);
      centralView.setUint16(28, name.length, true);
      centralView.setUint16(30, 0, true);
      centralView.setUint16(32, 0, true);
      centralView.setUint16(34, 0, true);
      centralView.setUint16(36, 0, true);
      centralView.setUint32(38, 0, true);
      centralView.setUint32(42, localOffset, true);
      centralHeader.set(name, 46);
      centralParts.push(centralHeader);
      localOffset += localHeader.length + data.length;
    }

    const centralDirectory = concatenateBytes(centralParts);
    const endRecord = new Uint8Array(22);
    const endView = new DataView(endRecord.buffer);
    endView.setUint32(0, 0x06054b50, true);
    endView.setUint16(4, 0, true);
    endView.setUint16(6, 0, true);
    endView.setUint16(8, files.length, true);
    endView.setUint16(10, files.length, true);
    endView.setUint32(12, centralDirectory.length, true);
    endView.setUint32(16, localOffset, true);
    endView.setUint16(20, 0, true);

    const archive = concatenateBytes([
      ...localParts,
      centralDirectory,
      endRecord,
    ]);
    return new Blob([archive], {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
  }

  function exportProgramDocx(programId) {
    const program = (state.data.programs || []).find(
      (item) => item.id === programId,
    );
    if (!program) {
      showToast("Не удалось найти программу для экспорта.", "error");
      return;
    }

    try {
      const blob = createDocxBlob(program);
      const filenameBase = (program.code || program.title || program.id)
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
        .trim()
        .slice(0, 100);
      const link = document.createElement("a");
      const url = URL.createObjectURL(blob);
      link.href = url;
      link.download = `${filenameBase || "program"}.docx`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("Файл Word подготовлен.", "success");
    } catch (err) {
      console.error("Не удалось подготовить документ Word:", err);
      showToast("Не удалось создать файл Word.", "error");
    }
  }

  // === Search ===
  function normalizeToken(raw) {
    return raw.toLowerCase().replace(/ё/g, "е").trim();
  }

  function stemRuToken(token) {
    if (token.length <= 4) return token;
    for (const suffix of STEM_SUFFIXES) {
      if (token.endsWith(suffix) && token.length - suffix.length >= 3) {
        return token.slice(0, -suffix.length);
      }
    }
    return token;
  }

  function tokenize(text, applyStem = false) {
    if (!text) return [];
    const cleaned = String(text)
      .toLowerCase()
      .replace(/ё/g, "е")
      .replace(/[^a-zа-яё0-9\s]+/gi, " ");
    const tokens = [];
    for (const part of cleaned.split(/\s+/)) {
      if (!part || STOP_WORDS.has(part)) continue;
      tokens.push(applyStem ? stemRuToken(part) : part);
    }
    return tokens;
  }

  function tokenizeWithOffsets(text) {
    const raw = String(text ?? "");
    const tokens = [];
    const regex = /[a-zа-яё0-9]+/gi;
    let match = regex.exec(raw);
    while (match) {
      const token = normalizeToken(match[0]);
      if (!STOP_WORDS.has(token)) {
        tokens.push({
          start: match.index,
          end: match.index + match[0].length,
          normalized: stemRuToken(token),
        });
      }
      match = regex.exec(raw);
    }
    return tokens;
  }

  function getProgramSearchableFields(program) {
    const content = program.content || {};
    const tags = program.tags || {};
    const topics = Array.isArray(content.topics) ? content.topics : [];
    const materials = Array.isArray(program.materials) ? program.materials : [];
    return [
      { label: "Название", weight: 3, text: program.title || "" },
      { label: "Код", weight: 2.5, text: program.code || "" },
      { label: "Аудитория", weight: 1.2, text: program.target_audience || "" },
      { label: "Формат", weight: 0.8, text: program.format || "" },
      { label: "Описание", weight: 1.8, text: content.summary || "" },
      {
        label: "Цели",
        weight: 1.7,
        text: (Array.isArray(content.goals) ? content.goals : []).join(". "),
      },
      {
        label: "Темы",
        weight: 1.5,
        text: topics
          .map((topic) =>
            [
              topic.title,
              ...(Array.isArray(topic.keywords) ? topic.keywords : []),
            ]
              .filter(Boolean)
              .join(" "),
          )
          .join(". "),
      },
      {
        label: "Компетенции",
        weight: 1.4,
        text: (Array.isArray(tags.competencies) ? tags.competencies : []).join(
          ". ",
        ),
      },
      {
        label: "Инструменты",
        weight: 1.4,
        text: (Array.isArray(tags.tools) ? tags.tools : []).join(". "),
      },
      {
        label: "Уровень аудитории",
        weight: 1,
        text: (Array.isArray(tags.audience_level)
          ? tags.audience_level
          : []
        ).join(". "),
      },
      ...materials.flatMap((material) => [
        {
          label: `Материал: ${material.title || "Без названия"}`,
          weight: 1,
          text: material.title || "",
        },
        {
          label: `Описание материала: ${material.title || "Без названия"}`,
          weight: 1,
          text: material.summary || "",
        },
        {
          label: `Материал: ${material.title || "Без названия"}`,
          weight: 0.9,
          text: [
            material.storage_location,
            ...(Array.isArray(material.exercises) ? material.exercises : []),
            ...(Array.isArray(material.key_topics) ? material.key_topics : []),
          ]
            .filter(Boolean)
            .join(". "),
        },
      ]),
    ].filter((field) => field.text);
  }

  function editDistanceWithinOne(first, second) {
    if (first === second) return true;
    if (Math.abs(first.length - second.length) > 1) return false;
    let i = 0;
    let j = 0;
    let edits = 0;
    while (i < first.length && j < second.length) {
      if (first[i] === second[j]) {
        i += 1;
        j += 1;
        continue;
      }
      edits += 1;
      if (edits > 1) return false;
      if (first.length > second.length) i += 1;
      else if (second.length > first.length) j += 1;
      else {
        i += 1;
        j += 1;
      }
    }
    if (i < first.length || j < second.length) edits += 1;
    return edits <= 1;
  }

  function getTokenMatchQuality(queryToken, candidateToken) {
    if (!queryToken || !candidateToken) return 0;
    if (queryToken === candidateToken) return 1;
    if (
      queryToken.length >= 4 &&
      candidateToken.length > queryToken.length &&
      candidateToken.startsWith(queryToken)
    ) {
      return 0.82;
    }
    if (
      Math.min(queryToken.length, candidateToken.length) >= 5 &&
      editDistanceWithinOne(queryToken, candidateToken)
    ) {
      return 0.68;
    }
    return 0;
  }

  const SEARCH_SYNONYMS = {
    кризис: ["кризис", "антикризис", "стабилиза"],
    обратная: ["обратн", "фидбек", "feedback", "диалог"],
    команда: ["команд", "тим", "team"],
    стратегия: ["стратег", "целеполаг", "okr"],
    стресс: ["стресс", "выгора", "устойчив"],
  };

  function expandQueryTokens(tokens) {
    const expanded = new Set(tokens);
    for (const token of tokens) {
      for (const [key, variants] of Object.entries(SEARCH_SYNONYMS)) {
        if (
          token.includes(key) ||
          variants.some((variant) => token.includes(variant))
        ) {
          variants.forEach((variant) => expanded.add(variant));
        }
      }
    }
    return [...expanded];
  }

  function matchesTextSearch(program, query) {
    const trimmed = query.trim();
    if (trimmed.length < 3) return true;
    const queryTokens = [...new Set(tokenize(trimmed, true))];
    if (!queryTokens.length) return true;
    const fieldTokens = getProgramSearchableFields(program).flatMap((field) =>
      tokenize(field.text, true),
    );
    return queryTokens.some((queryToken) =>
      fieldTokens.some(
        (candidateToken) =>
          getTokenMatchQuality(queryToken, candidateToken) > 0,
      ),
    );
  }

  function rankTextSearch(programs, query) {
    const trimmed = query.trim();
    const queryTokens = [...new Set(tokenize(trimmed, true))];
    if (trimmed.length < 3 || !queryTokens.length) {
      return programs.map((program) => ({ program, matchInfo: null }));
    }

    return programs
      .map((program, index) => {
        const fields = getProgramSearchableFields(program).map((field) => ({
          ...field,
          tokens: tokenize(field.text, true),
        }));
        let score = 0;
        let matchedTokenCount = 0;
        let bestField = null;
        let bestFieldScore = 0;
        const matchedLabels = new Set();
        const matchedTokens = [];

        for (const queryToken of queryTokens) {
          let bestMatch = null;
          for (const field of fields) {
            let quality = 0;
            for (const fieldToken of field.tokens) {
              quality = Math.max(
                quality,
                getTokenMatchQuality(queryToken, fieldToken),
              );
            }
            const fieldScore = quality * field.weight;
            if (fieldScore > (bestMatch ? bestMatch.score : 0)) {
              bestMatch = { field, quality, score: fieldScore };
            }
          }
          if (!bestMatch) continue;

          matchedTokenCount += 1;
          matchedTokens.push(queryToken);
          matchedLabels.add(bestMatch.field.label);
          score += bestMatch.score;
          if (bestMatch.score > bestFieldScore) {
            bestField = bestMatch.field;
            bestFieldScore = bestMatch.score;
          }
        }

        if (!matchedTokenCount || !bestField) return null;
        score += matchedTokenCount / queryTokens.length;
        return {
          program,
          index,
          score,
          matchInfo: {
            snippetLabel: `Совпадение: ${[...matchedLabels].join(", ")}`,
            snippetText: extractMatchingSnippet(bestField.text, matchedTokens),
            highlightTokens: queryTokens,
          },
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }

  function matchesDurationBucket(hours, bucket) {
    if (!bucket) return true;
    const h = Number(hours);
    if (!Number.isFinite(h) || h <= 0) return false;
    if (bucket === "lte8") return h <= 8;
    if (bucket === "8to16") return h > 8 && h <= 16;
    if (bucket === "16to32") return h > 16 && h <= 32;
    if (bucket === "gt32") return h > 32;
    return true;
  }

  function filterPrograms(programs, includeTextSearch = true) {
    const f = state.filters;
    return programs.filter((program) => {
      if (f.groupId && program.group_id !== f.groupId) return false;

      if (f.materialTypes.size > 0) {
        const presentTypes = new Set(
          (program.materials || []).map((m) => m.type),
        );
        for (const reqType of f.materialTypes) {
          if (!presentTypes.has(reqType)) return false;
        }
      }

      if (f.audienceLevels.size > 0) {
        const levels =
          program.tags && Array.isArray(program.tags.audience_level)
            ? program.tags.audience_level
            : [];
        const hasAny = levels.some((lvl) => f.audienceLevels.has(lvl));
        if (!hasAny) return false;
      }

      const totalHours = program.duration ? program.duration.total_hours : 0;
      if (!matchesDurationBucket(totalHours, f.duration)) return false;

      if (f.formats.size > 0 && !f.formats.has(program.format)) return false;

      if (includeTextSearch && !matchesTextSearch(program, state.searchQuery)) {
        return false;
      }

      return true;
    });
  }

  function buildTfidfIndex(programs) {
    const docs = [];
    const dfMap = new Map();

    for (const program of programs) {
      const content = program.content || {};
      const tags = program.tags || {};
      const topics = Array.isArray(content.topics) ? content.topics : [];
      const materials = Array.isArray(program.materials)
        ? program.materials
        : [];

      const fields = [
        { label: "Название", weight: 3, text: program.title || "" },
        { label: "Описание", weight: 2, text: content.summary || "" },
        { label: "Цели", weight: 2, text: (content.goals || []).join(". ") },
        {
          label: "Темы",
          weight: 1.5,
          text: topics
            .map((t) => `${t.title || ""} ${(t.keywords || []).join(" ")}`)
            .join(". "),
        },
        {
          label: "Компетенции и инструменты",
          weight: 1.5,
          text: `${(tags.competencies || []).join(", ")} ${(tags.tools || []).join(", ")}`,
        },
        {
          label: "Целевая аудитория",
          weight: 1,
          text: program.target_audience || "",
        },
      ];

      for (const m of materials) {
        const matText = [
          m.title,
          m.summary,
          (m.exercises || []).join(". "),
          (m.key_topics || []).join(", "),
          m.storage_location,
        ]
          .filter(Boolean)
          .join(". ");
        fields.push({
          label: `Материал: ${m.title || "Без названия"}`,
          weight: 1,
          text: matText,
          storageLocation: m.storage_location || "",
        });
      }

      const uniqueTerms = new Set();
      const fieldStats = fields.map((field) => {
        const tokens = tokenize(field.text, true);
        const tf = new Map();
        for (const t of tokens) {
          tf.set(t, (tf.get(t) || 0) + 1);
          uniqueTerms.add(t);
        }
        return { ...field, tf, totalTokens: tokens.length || 1 };
      });

      for (const term of uniqueTerms) {
        dfMap.set(term, (dfMap.get(term) || 0) + 1);
      }

      docs.push({ program, fieldStats });
    }

    const totalDocs = docs.length || 1;
    const idfMap = new Map();
    for (const [term, df] of dfMap.entries()) {
      idfMap.set(term, Math.log((totalDocs + 1) / (df + 1)) + 1);
    }

    return { docs, idfMap };
  }

  function extractMatchingSnippet(text, queryTokens, maxLen = 160) {
    const safeText = String(text || "").trim();
    if (!safeText) return "";
    let bestIdx = -1;
    for (const span of tokenizeWithOffsets(safeText)) {
      if (
        queryTokens.some(
          (token) => getTokenMatchQuality(token, span.normalized) > 0,
        )
      ) {
        bestIdx = span.start;
        break;
      }
    }
    if (bestIdx === -1) {
      return safeText.length > maxLen
        ? `${safeText.slice(0, maxLen).trim()}…`
        : safeText;
    }
    const start = Math.max(0, bestIdx - Math.floor(maxLen / 3));
    const end = Math.min(safeText.length, start + maxLen);
    let snippet = safeText.slice(start, end).trim();
    if (start > 0) snippet = `…${snippet}`;
    if (end < safeText.length) snippet = `${snippet}…`;
    return snippet;
  }

  function runSmartSearch(programs, query) {
    const trimmed = query.trim();
    if (trimmed.length < 3) return [];

    if (!state.tfidfIndex) {
      state.tfidfIndex = buildTfidfIndex(state.data.programs);
    }

    const queryTokens = expandQueryTokens(tokenize(trimmed, true));
    if (!queryTokens.length) return [];
    const allowedIds = new Set(programs.map((p) => p.id));
    const rawResults = [];

    for (const doc of state.tfidfIndex.docs) {
      if (!allowedIds.has(doc.program.id)) continue;
      let totalScore = 0;
      let bestField = null;
      let bestFieldScore = 0;
      let bestMaterialLocation = "";

      for (const field of doc.fieldStats) {
        let fieldScore = 0;
        for (const qToken of queryTokens) {
          let tfVal = field.tf.get(qToken) || 0;
          let idfVal = state.tfidfIndex.idfMap.get(qToken) || 1;
          if (tfVal === 0) {
            for (const [docTerm, count] of field.tf.entries()) {
              const quality = getTokenMatchQuality(qToken, docTerm);
              if (quality > 0) {
                tfVal += count * quality;
                idfVal = Math.max(
                  idfVal,
                  state.tfidfIndex.idfMap.get(docTerm) || 1,
                );
              }
            }
          }
          if (tfVal > 0) {
            fieldScore += (tfVal / field.totalTokens) * idfVal * field.weight;
          }
        }
        totalScore += fieldScore;
        if (fieldScore > bestFieldScore) {
          bestFieldScore = fieldScore;
          bestField = field;
        }
        if (fieldScore > 0 && field.storageLocation && !bestMaterialLocation) {
          bestMaterialLocation = field.storageLocation;
        }
      }

      if (totalScore > 0 && bestField) {
        rawResults.push({
          program: doc.program,
          rawScore: totalScore,
          snippetLabel: bestField.label,
          snippetText: extractMatchingSnippet(bestField.text, queryTokens),
          storageLocation: bestField.storageLocation || bestMaterialLocation,
          highlightTokens: queryTokens,
        });
      }
    }

    if (!rawResults.length) return [];
    rawResults.sort((a, b) => b.rawScore - a.rawScore);
    const maxScore = rawResults[0].rawScore;
    return rawResults.slice(0, 5).map((item) => ({
      ...item,
      score: maxScore > 0 ? Math.round((item.rawScore / maxScore) * 100) : 0,
    }));
  }

  function highlightTextHtml(text, query, queryTokensOverride = null) {
    const raw = String(text ?? "");
    const queryTokens = queryTokensOverride || [
      ...new Set(tokenize(query, true)),
    ];
    if (!queryTokens.length) return escapeHtml(raw);

    const spans = tokenizeWithOffsets(raw).filter((span) =>
      queryTokens.some(
        (token) => getTokenMatchQuality(token, span.normalized) > 0,
      ),
    );
    if (!spans.length) return escapeHtml(raw);

    let result = "";
    let cursor = 0;
    for (const span of spans) {
      result += escapeHtml(raw.slice(cursor, span.start));
      result += `<mark>${escapeHtml(raw.slice(span.start, span.end))}</mark>`;
      cursor = span.end;
    }
    return result + escapeHtml(raw.slice(cursor));
  }

  // === Render ===
  function getGroupTitle(groupId) {
    const groups = (state.data && state.data.groups) || [];
    const found = groups.find((g) => g.id === groupId);
    return found ? found.title : "Без группы";
  }

  function renderFacetControls() {
    const data = state.data;
    if (!data) return;

    const groups = [...(data.groups || [])].sort(
      (a, b) => (a.order || 0) - (b.order || 0),
    );
    const currentGroup = state.filters.groupId;
    dom.filterGroup.innerHTML = `<option value="">Все группы</option>${groups
      .map(
        (g) =>
          `<option value="${escapeHtml(g.id)}"${g.id === currentGroup ? " selected" : ""}>${escapeHtml(g.title)}</option>`,
      )
      .join("")}`;

    dom.filterMaterialTypes.innerHTML = MATERIAL_TYPES.map((type) => {
      const meta = MATERIAL_TYPE_META[type] || { label: type, icon: "📎" };
      const checked = state.filters.materialTypes.has(type) ? " checked" : "";
      return `
        <label class="checkbox-item">
          <input type="checkbox" data-facet="materialTypes" value="${escapeHtml(type)}"${checked}>
          <span>${meta.icon} ${escapeHtml(meta.label)}</span>
        </label>`;
    }).join("");

    const levels = new Set();
    const formats = new Set();
    for (const p of data.programs || []) {
      const pLevels =
        p.tags && Array.isArray(p.tags.audience_level)
          ? p.tags.audience_level
          : [];
      for (const lvl of pLevels) if (lvl) levels.add(lvl);
      if (p.format) formats.add(p.format);
    }

    const sortedLevels = [...levels].sort((a, b) => a.localeCompare(b, "ru"));
    dom.filterAudienceLevels.innerHTML = sortedLevels.length
      ? sortedLevels
          .map((lvl) => {
            const checked = state.filters.audienceLevels.has(lvl)
              ? " checked"
              : "";
            return `
          <label class="checkbox-item">
            <input type="checkbox" data-facet="audienceLevels" value="${escapeHtml(lvl)}"${checked}>
            <span>${escapeHtml(lvl)}</span>
          </label>`;
          })
          .join("")
      : '<span class="field-hint">Нет данных</span>';

    const sortedFormats = [...formats].sort((a, b) => a.localeCompare(b, "ru"));
    dom.filterFormats.innerHTML = sortedFormats.length
      ? sortedFormats
          .map((fmt) => {
            const checked = state.filters.formats.has(fmt) ? " checked" : "";
            return `
          <label class="checkbox-item">
            <input type="checkbox" data-facet="formats" value="${escapeHtml(fmt)}"${checked}>
            <span>${escapeHtml(fmt)}</span>
          </label>`;
          })
          .join("")
      : '<span class="field-hint">Нет данных</span>';

    dom.filterDuration.value = state.filters.duration;
  }

  function renderProgramCard(program, options = {}) {
    const highlightQuery = options.highlightQuery || "";
    const matchInfo = options.matchInfo || null;
    const highlightTokens = matchInfo ? matchInfo.highlightTokens : null;
    const highlight = (text) =>
      highlightTextHtml(text, highlightQuery, highlightTokens);
    const groupTitle = getGroupTitle(program.group_id);
    const hours = program.duration?.total_hours ?? "—";
    const days = program.duration?.days ?? "—";
    const competencies =
      program.tags && Array.isArray(program.tags.competencies)
        ? program.tags.competencies
        : [];
    const tools =
      program.tags && Array.isArray(program.tags.tools)
        ? program.tags.tools
        : [];
    const materials = Array.isArray(program.materials) ? program.materials : [];

    const scoreBadgeHtml =
      matchInfo && Number.isFinite(matchInfo.score)
        ? `<span class="badge-score">${escapeHtml(matchInfo.score)}%</span>`
        : "";

    const snippetHtml = matchInfo
      ? `
        <div class="snippet-box">
          <div class="snippet-label">${escapeHtml(matchInfo.snippetLabel)}</div>
          <div>${highlight(matchInfo.snippetText)}</div>
          ${
            matchInfo.storageLocation
              ? `<div class="snippet-location"><strong>Где хранится:</strong> ${highlight(matchInfo.storageLocation)}</div>`
              : ""
          }
        </div>`
      : "";

    const materialsHtml = materials
      .map((mat) => {
        const meta = MATERIAL_TYPE_META[mat.type] || MATERIAL_TYPE_META.other;
        const safeUrl =
          mat.url && /^https?:\/\//i.test(mat.url) ? escapeHtml(mat.url) : "";
        return `
        <div class="material-item">
          <div class="material-head">
            <span class="material-title">${meta.icon} ${highlight(mat.title || "Без названия")}</span>
            <span class="material-type">${escapeHtml(meta.label)}</span>
          </div>
          ${mat.summary ? `<p class="material-desc">${highlight(mat.summary)}</p>` : ""}
          ${
            mat.storage_location
              ? `<div class="material-location"><strong>Путь:</strong> ${highlight(mat.storage_location)}</div>`
              : ""
          }
          ${
            safeUrl
              ? `<a href="${safeUrl}" class="material-link" target="_blank" rel="noopener noreferrer">Открыть материал ↗</a>`
              : ""
          }
        </div>`;
      })
      .join("");

    return `
      <article class="program-card" data-program-id="${escapeHtml(program.id)}">
        <div class="card-top">
          <div class="card-badges">
            <span class="badge-group">${escapeHtml(groupTitle)}</span>
            <span class="badge-code">${highlight(program.code || "")}</span>
          </div>
          ${scoreBadgeHtml}
        </div>
        <h3 class="card-title">${highlight(program.title || "")}</h3>
        <div class="card-meta">
          ${escapeHtml(hours)} ч / ${escapeHtml(days)} дн · ${escapeHtml(program.format || "Не указан")} · ${escapeHtml(program.target_audience || "Не указана")}
        </div>
        <div class="card-owners">
          <span><strong>Руководитель:</strong> ${escapeHtml(program.program_manager || "Не указан")}</span>
          <span><strong>Основной методолог:</strong> ${escapeHtml(program.lead_methodologist || "Не указан")}</span>
        </div>
        ${
          snippetHtml ||
          (program.content && program.content.summary
            ? `<p class="card-summary">${highlight(program.content.summary)}</p>`
            : "")
        }
        ${
          competencies.length || tools.length
            ? `
          <div class="chips-row">
            ${competencies.map((c) => `<span class="chip">${highlight(c)}</span>`).join("")}
            ${tools.map((t) => `<span class="chip chip-tool">${highlight(t)}</span>`).join("")}
          </div>`
            : ""
        }
        <details class="materials-details">
          <summary class="materials-summary">Материалы и где хранится (${materials.length})</summary>
          <div class="materials-list">${materialsHtml || '<span class="field-hint">Материалы не добавлены</span>'}</div>
        </details>
        <div class="card-footer">
          <button type="button" class="btn btn-primary btn-sm export-program-docx-btn" data-program-id="${escapeHtml(program.id)}">Скачать Word</button>
          ${
            state.catalogAvailable
              ? `<button type="button" class="btn btn-secondary btn-sm edit-program-btn" data-program-id="${escapeHtml(program.id)}">Редактировать</button>`
              : ""
          }
        </div>
      </article>`;
  }

  function updateCounters(shown, total) {
    const label = `Найдено: ${shown} из ${total}`;
    dom.headerCounter.textContent = label;
    dom.sidebarCounter.textContent = label;
  }

  function renderMain() {
    const allPrograms = (state.data && state.data.programs) || [];
    const filtered = filterPrograms(allPrograms, state.mode === "top5");

    if (state.mode === "top5") {
      dom.allProgramsSection.hidden = true;
      dom.top5Section.hidden = false;

      if (state.smartQuery.trim().length < 3) {
        dom.top5Subtitle.textContent =
          "Введите минимум 3 символа в поле «Умный поиск»";
        dom.top5List.innerHTML = "";
        dom.emptyState.hidden = true;
        updateCounters(0, allPrograms.length);
        return;
      }

      const topResults = runSmartSearch(filtered, state.smartQuery);
      dom.top5Subtitle.textContent = `Показаны лучшие совпадения (до 5)`;
      updateCounters(topResults.length, allPrograms.length);

      if (!topResults.length) {
        dom.top5List.innerHTML = "";
        dom.emptyState.hidden = false;
        return;
      }

      dom.emptyState.hidden = true;
      dom.top5List.innerHTML = topResults
        .map((res) =>
          renderProgramCard(res.program, {
            highlightQuery: state.smartQuery,
            matchInfo: res,
          }),
        )
        .join("");
      return;
    }

    dom.top5Section.hidden = true;
    dom.allProgramsSection.hidden = false;
    const rankedResults = rankTextSearch(filtered, state.searchQuery);
    updateCounters(rankedResults.length, allPrograms.length);

    if (!rankedResults.length) {
      dom.programsGrid.innerHTML = "";
      dom.emptyState.hidden = false;
      return;
    }

    dom.emptyState.hidden = true;
    dom.programsGrid.innerHTML = rankedResults
      .map((result) =>
        renderProgramCard(result.program, {
          highlightQuery: state.searchQuery,
          matchInfo: result.matchInfo,
        }),
      )
      .join("");
  }

  function setMode(mode) {
    state.mode = mode;
    dom.modeAllBtn.classList.toggle("active", mode === "all");
    dom.modeAllBtn.setAttribute("aria-selected", String(mode === "all"));
    dom.modeTop5Btn.classList.toggle("active", mode === "top5");
    dom.modeTop5Btn.setAttribute("aria-selected", String(mode === "top5"));
    renderMain();
  }

  function resetFilters() {
    state.searchQuery = "";
    state.smartQuery = "";
    state.filters.groupId = "";
    state.filters.materialTypes.clear();
    state.filters.audienceLevels.clear();
    state.filters.duration = "";
    state.filters.formats.clear();
    dom.textSearchInput.value = "";
    dom.smartSearchInput.value = "";
    renderFacetControls();
    renderMain();
  }

  // === Edit ===
  function openEditModal(programId) {
    if (!state.catalogAvailable) {
      showToast("Каталог ещё не загружен из Supabase.", "error");
      return;
    }
    const existing = programId
      ? (state.data.programs || []).find((p) => p.id === programId)
      : null;
    const program = existing || {
      id: generateId("prg"),
      group_id: state.data.groups?.[0]?.id || "",
      code: "",
      title: "",
      target_audience: "",
      program_manager: "",
      lead_methodologist: "",
      duration: {},
      format: "",
      tags: { competencies: [], tools: [], audience_level: [] },
      content: { summary: "", goals: [], topics: [] },
      materials: [],
    };
    state.lastFocusedElement = document.activeElement;
    state.editingProgramId = existing ? programId : null;
    dom.editModalTitle.textContent = existing
      ? "Редактирование программы"
      : "Новая программа";
    dom.modalDeleteBtn.hidden = !existing;
    dom.modalDeleteConfirm.hidden = true;
    state.editDraft = deepClone(program);
    state.editDraft.content = state.editDraft.content || {
      summary: "",
      goals: [],
      topics: [],
    };
    state.editDraft.content.goals = Array.isArray(state.editDraft.content.goals)
      ? state.editDraft.content.goals
      : [];
    state.editDraft.content.topics = Array.isArray(
      state.editDraft.content.topics,
    )
      ? state.editDraft.content.topics
      : [];
    state.editDraft.tags = state.editDraft.tags || {
      competencies: [],
      tools: [],
      audience_level: [],
    };
    state.editDraft.tags.competencies = Array.isArray(
      state.editDraft.tags.competencies,
    )
      ? state.editDraft.tags.competencies
      : [];
    state.editDraft.tags.tools = Array.isArray(state.editDraft.tags.tools)
      ? state.editDraft.tags.tools
      : [];
    state.editDraft.tags.audience_level = Array.isArray(
      state.editDraft.tags.audience_level,
    )
      ? state.editDraft.tags.audience_level
      : [];
    state.editDraft.duration = state.editDraft.duration || {};
    state.editDraft.materials = Array.isArray(state.editDraft.materials)
      ? state.editDraft.materials
      : [];
    state.editDirty = false;

    clearValidationErrors();
    dom.modalDirtyConfirm.hidden = true;
    populateEditForm();
    dom.editModalBackdrop.hidden = false;
    dom.editTitle.focus();
  }

  function closeEditModal(force = false) {
    if (!force && state.editDirty) {
      dom.modalDirtyConfirm.hidden = false;
      return;
    }
    if (force) clearLocalDraft();
    dom.editModalBackdrop.hidden = true;
    dom.modalDirtyConfirm.hidden = true;
    state.editingProgramId = null;
    state.editDraft = null;
    state.editDirty = false;
    if (
      state.lastFocusedElement &&
      typeof state.lastFocusedElement.focus === "function"
    ) {
      state.lastFocusedElement.focus();
    }
  }

  function markEditDirty() {
    state.editDirty = true;
    persistLocalDraft();
  }

  function syncEditDraftFromForm() {
    if (!state.editDraft) return;
    state.editDraft.title = dom.editTitle.value;
    state.editDraft.code = dom.editCode.value;
    state.editDraft.target_audience = dom.editAudience.value;
    state.editDraft.program_manager = dom.editProgramManager.value;
    state.editDraft.lead_methodologist = dom.editLeadMethodologist.value;
    state.editDraft.format = dom.editFormat.value;
    state.editDraft.group_id = dom.editGroup.value;
    state.editDraft.duration.total_hours = dom.editHours.value;
    state.editDraft.duration.days = dom.editDays.value;
    state.editDraft.content.summary = dom.editSummary.value;
  }

  function persistLocalDraft() {
    const key = getDraftStorageKey();
    if (!key || !state.editDraft || !state.editDirty) return;
    syncEditDraftFromForm();
    try {
      window.localStorage.setItem(
        key,
        JSON.stringify({
          version: 1,
          editingProgramId: state.editingProgramId,
          program: state.editDraft,
          savedAt: new Date().toISOString(),
        }),
      );
    } catch (err) {
      console.warn("Ошибка сохранения черновика в localStorage:", err);
      showToast(
        "Не удалось сохранить черновик восстановления в этом браузере.",
        "error",
      );
    }
  }

  function restoreLocalDraft() {
    const draft = loadFromLocalStorage();
    if (!draft || !state.catalogAvailable) return;
    if (!window.confirm("Найден несохранённый черновик. Восстановить его?")) {
      clearLocalDraft();
      return;
    }

    const program = deepClone(draft.program);
    program.duration = program.duration || {};
    const existing = state.data.programs.find((item) => item.id === program.id);
    state.editingProgramId = existing ? program.id : null;
    state.editDraft = program;
    state.editDirty = true;
    state.lastFocusedElement = document.activeElement;
    dom.editModalTitle.textContent = existing
      ? "Восстановленный черновик программы"
      : "Восстановленный черновик новой программы";
    dom.modalDeleteBtn.hidden = !existing;
    dom.modalDeleteConfirm.hidden = true;
    dom.modalDirtyConfirm.hidden = true;
    clearValidationErrors();
    populateEditForm();
    dom.editModalBackdrop.hidden = false;
    dom.editTitle.focus();
    showToast("Черновик восстановлен. Сохраните его в Supabase.", "info");
  }

  function clearValidationErrors() {
    dom.errTitle.textContent = "";
    dom.errCode.textContent = "";
    dom.errHours.textContent = "";
    dom.errDays.textContent = "";
  }

  function refreshEmptyFieldStates() {
    const form = document.getElementById("edit-program-form");
    if (!form) return;
    form.querySelectorAll("input, textarea, select").forEach((field) => {
      const empty = String(field.value ?? "").trim() === "";
      field.classList.toggle("is-empty-field", empty);
      field.title = empty ? "Поле пока не заполнено" : "";
    });
    form.querySelectorAll(".chips-editor").forEach((editor) => {
      editor.classList.toggle(
        "is-empty-field",
        !editor.querySelector(".chip-editable"),
      );
    });
  }

  function populateEditForm() {
    const d = state.editDraft;
    dom.editTitle.value = d.title || "";
    dom.editCode.value = d.code || "";
    dom.editAudience.value = d.target_audience || "";
    dom.editProgramManager.value = d.program_manager || "";
    dom.editLeadMethodologist.value = d.lead_methodologist || "";
    dom.editFormat.value = d.format || "";
    dom.editGroup.innerHTML = [
      `<option value="">Без группы</option>`,
      ...(state.data && Array.isArray(state.data.groups)
        ? state.data.groups
        : []
      ).map(
        (group) =>
          `<option value="${escapeHtml(group.id)}">${escapeHtml(group.title || group.id)}</option>`,
      ),
    ].join("");
    dom.editGroup.value = d.group_id || "";
    dom.editHours.value = d.duration.total_hours ?? "";
    dom.editDays.value = d.duration.days ?? "";
    dom.editSummary.value = d.content.summary || "";

    renderGoalsEditor();
    renderTopicsEditor();
    renderChipsEditor("competencies");
    renderChipsEditor("tools");
    renderChipsEditor("audience_level");
    renderMaterialsEditor();
    refreshEmptyFieldStates();
  }

  function renderGoalsEditor() {
    const goals = state.editDraft.content.goals;
    dom.editGoalsList.innerHTML = goals
      .map(
        (goal, idx) => `
      <div class="editable-row">
        <input type="text" class="text-input" data-goal-idx="${idx}" value="${escapeHtml(goal)}" placeholder="Цель программы">
        <button type="button" class="btn btn-secondary btn-sm" data-remove-goal="${idx}" aria-label="Удалить цель">✕</button>
      </div>`,
      )
      .join("");
    refreshEmptyFieldStates();
  }

  function renderChipsEditor(tagKey) {
    const container = document.getElementById(`edit-chips-${tagKey}`);
    if (!container) return;
    const list = state.editDraft.tags[tagKey] || [];
    container.innerHTML = `
      <div class="chips-list">
        ${list
          .map(
            (val, idx) => `
          <span class="chip-editable">
            <span>${escapeHtml(val)}</span>
            <button type="button" class="chip-remove-btn" data-chip-remove="${tagKey}" data-chip-idx="${idx}" aria-label="Удалить ${escapeHtml(val)}">×</button>
          </span>`,
          )
          .join("")}
      </div>
      <div class="chip-add-row">
        <input type="text" class="text-input" data-chip-input="${tagKey}" placeholder="Добавить...">
        <button type="button" class="btn btn-secondary btn-sm" data-chip-add="${tagKey}">+</button>
      </div>`;
    refreshEmptyFieldStates();
  }

  function renderTopicsEditor() {
    const topics = state.editDraft.content.topics;
    dom.editTopicsList.innerHTML = topics
      .map((topic, idx) => {
        const keywords = Array.isArray(topic.keywords) ? topic.keywords : [];
        return `
        <div class="editable-card" data-topic-card="${idx}">
          <div class="editable-card-head">
            <span class="field-label">Тема ${idx + 1}</span>
            <div class="editable-card-actions">
              <button type="button" class="btn btn-secondary btn-sm" data-topic-up="${idx}" ${idx === 0 ? "disabled" : ""} aria-label="Переместить выше">↑</button>
              <button type="button" class="btn btn-secondary btn-sm" data-topic-down="${idx}" ${idx === topics.length - 1 ? "disabled" : ""} aria-label="Переместить ниже">↓</button>
              <button type="button" class="btn btn-secondary btn-sm" data-topic-ask-del="${idx}" aria-label="Удалить тему">Удалить</button>
            </div>
          </div>
          <div class="inline-confirm" data-topic-confirm="${idx}" hidden>
            <span>Удалить тему?</span>
            <div class="inline-confirm-actions">
              <button type="button" class="btn btn-danger btn-sm" data-topic-confirm-del="${idx}">Да</button>
              <button type="button" class="btn btn-secondary btn-sm" data-topic-cancel-del="${idx}">Нет</button>
            </div>
          </div>
          <input type="text" class="text-input" data-topic-title="${idx}" value="${escapeHtml(topic.title || "")}" placeholder="Название темы">
          <div class="chips-editor">
            <div class="chips-list">
              ${keywords
                .map(
                  (kw, kwIdx) => `
                <span class="chip-editable">
                  <span>${escapeHtml(kw)}</span>
                  <button type="button" class="chip-remove-btn" data-topic-kw-remove="${idx}:${kwIdx}" aria-label="Удалить ключевое слово">×</button>
                </span>`,
                )
                .join("")}
            </div>
            <div class="chip-add-row">
              <input type="text" class="text-input" data-topic-kw-input="${idx}" placeholder="Ключевое слово...">
              <button type="button" class="btn btn-secondary btn-sm" data-topic-kw-add="${idx}">+</button>
            </div>
          </div>
        </div>`;
      })
      .join("");
    refreshEmptyFieldStates();
  }

  function renderMaterialsEditor() {
    const materials = state.editDraft.materials;
    dom.editMaterialsList.innerHTML = materials
      .map(
        (mat, idx) => `
      <div class="editable-card" data-mat-card="${idx}">
        <div class="editable-card-head">
          <span class="field-label">Материал #${idx + 1}</span>
          <button type="button" class="btn btn-secondary btn-sm" data-mat-ask-del="${idx}">Удалить материал</button>
        </div>
        <div class="inline-confirm" data-mat-confirm="${idx}" hidden>
          <span>Удалить этот материал?</span>
          <div class="inline-confirm-actions">
            <button type="button" class="btn btn-danger btn-sm" data-mat-confirm-del="${idx}">Да</button>
            <button type="button" class="btn btn-secondary btn-sm" data-mat-cancel-del="${idx}">Нет</button>
          </div>
        </div>
        <div class="form-grid-2">
          <div class="form-field">
            <label class="field-label">Тип</label>
            <select class="select-input" data-mat-field="${idx}:type">
              ${MATERIAL_TYPES.map((t) => `<option value="${escapeHtml(t)}"${mat.type === t ? " selected" : ""}>${escapeHtml(MATERIAL_TYPE_META[t].label)}</option>`).join("")}
            </select>
          </div>
          <div class="form-field">
            <label class="field-label">Название</label>
            <input type="text" class="text-input" data-mat-field="${idx}:title" value="${escapeHtml(mat.title || "")}">
          </div>
        </div>
        <div class="form-grid-2">
          <div class="form-field">
            <label class="field-label">Путь хранения (storage_location)</label>
            <input type="text" class="text-input" data-mat-field="${idx}:storage_location" value="${escapeHtml(mat.storage_location || "")}">
          </div>
          <div class="form-field">
            <label class="field-label">Ссылка (url)</label>
            <input type="url" class="text-input" data-mat-field="${idx}:url" value="${escapeHtml(mat.url || "")}">
          </div>
        </div>
        <div class="form-field">
          <label class="field-label">Описание</label>
          <textarea class="textarea-input" rows="2" data-mat-field="${idx}:summary">${escapeHtml(mat.summary || "")}</textarea>
        </div>
        <div class="form-grid-2">
          <div class="form-field">
            <label class="field-label">Ключевые темы (через запятую)</label>
            <input type="text" class="text-input" data-mat-array="${idx}:key_topics" value="${escapeHtml((mat.key_topics || []).join(", "))}">
          </div>
          <div class="form-field">
            <label class="field-label">Упражнения (через запятую)</label>
            <input type="text" class="text-input" data-mat-array="${idx}:exercises" value="${escapeHtml((mat.exercises || []).join(", "))}">
          </div>
        </div>
      </div>`,
      )
      .join("");
    refreshEmptyFieldStates();
  }

  async function saveEditModal() {
    if (!state.catalogAvailable) {
      showToast("Каталог ещё не загружен из Supabase.", "error");
      return;
    }
    clearValidationErrors();
    const title = dom.editTitle.value.trim();
    const code = dom.editCode.value.trim();
    const hoursValue = dom.editHours.value.trim();
    const daysValue = dom.editDays.value.trim();
    const hours = hoursValue === "" ? undefined : Number(hoursValue);
    const days = daysValue === "" ? undefined : Number(daysValue);
    let hasError = false;

    if (!title) {
      dom.errTitle.textContent = "Название обязательно.";
      hasError = true;
    }
    if (!code) {
      dom.errCode.textContent = "Код программы обязателен.";
      hasError = true;
    }
    if (hoursValue !== "" && (!Number.isFinite(hours) || hours <= 0)) {
      dom.errHours.textContent =
        "Укажите положительное число часов или оставьте поле пустым.";
      hasError = true;
    }
    if (daysValue !== "" && (!Number.isFinite(days) || days <= 0)) {
      dom.errDays.textContent =
        "Укажите положительное число дней или оставьте поле пустым.";
      hasError = true;
    }
    if (hasError) return;

    state.editDraft.title = title;
    state.editDraft.code = code;
    state.editDraft.target_audience = dom.editAudience.value.trim();
    state.editDraft.program_manager = dom.editProgramManager.value.trim();
    state.editDraft.lead_methodologist = dom.editLeadMethodologist.value.trim();
    state.editDraft.format = dom.editFormat.value.trim();
    state.editDraft.group_id = dom.editGroup.value;
    const duration = {};
    if (hours !== undefined) duration.total_hours = hours;
    if (days !== undefined) duration.days = days;
    state.editDraft.duration = duration;
    state.editDraft.content.summary = dom.editSummary.value.trim();
    state.editDraft.content.goals = state.editDraft.content.goals
      .map((g) => g.trim())
      .filter(Boolean);
    state.editDraft.content.topics.forEach((t, i) => {
      t.order = i + 1;
    });

    const nextData = deepClone(state.data);
    const existingIndex = state.editingProgramId
      ? nextData.programs.findIndex((p) => p.id === state.editingProgramId)
      : nextData.programs.findIndex((p) => p.id === state.editDraft.id);
    const programToSave = deepClone(state.editDraft);
    if (!Object.keys(programToSave.duration || {}).length) {
      delete programToSave.duration;
    }
    if (existingIndex !== -1) {
      nextData.programs[existingIndex] = programToSave;
    } else {
      nextData.programs.push(programToSave);
    }
    nextData.updated_at = getTodayIsoDate();

    try {
      await saveCatalogToSupabase(nextData);
      closeEditModal(true);
      showToast(
        existingIndex !== -1
          ? "Сохранено в Универсаме"
          : "Программа добавлена в Универсаме",
        "success",
      );
    } catch (err) {
      console.error("Не удалось сохранить программу:", err);
      showToast(
        `Не удалось сохранить: ${err.message || "ошибка Supabase"}`,
        "error",
      );
    }
  }

  async function deleteEditingProgram() {
    if (!state.catalogAvailable || !state.editingProgramId) return;
    const nextData = deepClone(state.data);
    nextData.programs = nextData.programs.filter(
      (p) => p.id !== state.editingProgramId,
    );
    if (nextData.programs.length === state.data.programs.length) return;
    nextData.updated_at = getTodayIsoDate();
    try {
      await saveCatalogToSupabase(nextData);
      closeEditModal(true);
      showToast("Программа удалена из Supabase", "success");
    } catch (err) {
      console.error("Не удалось удалить программу:", err);
      showToast(
        `Не удалось удалить: ${err.message || "ошибка Supabase"}`,
        "error",
      );
    }
  }

  function handleModalFocusTrap(event) {
    if (event.key !== "Tab" || dom.editModalBackdrop.hidden) return;
    const focusables = dom.editModal.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  // === Theme ===
  function applyTheme(theme) {
    const valid =
      theme === "light" || theme === "dark" || theme === "auto"
        ? theme
        : "auto";
    document.documentElement.setAttribute("data-theme", valid);
    const icons = { light: "☀️", dark: "🌙", auto: "🌓" };
    if (dom.themeIcon) dom.themeIcon.textContent = icons[valid];
    if (dom.themeToggleBtn) {
      dom.themeToggleBtn.title = `Тема: ${valid === "auto" ? "системная" : valid === "dark" ? "тёмная" : "светлая"}`;
    }
  }

  function initTheme() {
    let saved = "auto";
    try {
      saved = window.localStorage.getItem(THEME_KEY) || "auto";
    } catch (err) {
      console.warn("Не удалось прочитать тему из localStorage:", err);
    }
    applyTheme(saved);
  }

  function toggleTheme() {
    const current =
      document.documentElement.getAttribute("data-theme") || "auto";
    const next =
      current === "auto" ? "dark" : current === "dark" ? "light" : "auto";
    applyTheme(next);
    try {
      window.localStorage.setItem(THEME_KEY, next);
    } catch (err) {
      console.warn("Не удалось сохранить тему в localStorage:", err);
    }
  }

  function openMobileSidebar() {
    dom.sidebar.classList.add("open");
    dom.sidebarBackdrop.hidden = false;
    dom.mobileFilterToggle.setAttribute("aria-expanded", "true");
    document.body.classList.add("scroll-lock");
  }

  function closeMobileSidebar() {
    dom.sidebar.classList.remove("open");
    dom.sidebarBackdrop.hidden = true;
    dom.mobileFilterToggle.setAttribute("aria-expanded", "false");
    document.body.classList.remove("scroll-lock");
  }

  function cacheDom() {
    dom.addProgramBtn = document.getElementById("add-program-btn");
    dom.headerCounter = document.getElementById("header-counter");
    dom.sidebarCounter = document.getElementById("sidebar-counter");
    dom.importJsonInput = document.getElementById("import-json-input");
    dom.importJsonLabel = document.getElementById("import-json-label");
    dom.openJsonTextBtn = document.getElementById("open-json-text-btn");
    dom.jsonTextModalBackdrop = document.getElementById(
      "json-text-modal-backdrop",
    );
    dom.jsonTextInput = document.getElementById("json-text-input");
    dom.jsonTextError = document.getElementById("json-text-error");
    dom.jsonTextCloseBtn = document.getElementById("json-text-close-btn");
    dom.jsonTextCancelBtn = document.getElementById("json-text-cancel-btn");
    dom.jsonTextImportBtn = document.getElementById("json-text-import-btn");
    dom.downloadCsvTemplateBtn = document.getElementById(
      "download-csv-template-btn",
    );
    dom.exportJsonBtn = document.getElementById("export-json-btn");
    dom.themeToggleBtn = document.getElementById("theme-toggle-btn");
    dom.themeIcon = document.getElementById("theme-icon");
    dom.mobileFilterToggle = document.getElementById("mobile-filter-toggle");
    dom.sidebar = document.getElementById("sidebar");
    dom.sidebarBackdrop = document.getElementById("sidebar-backdrop");
    dom.sidebarCloseBtn = document.getElementById("sidebar-close-btn");
    dom.modeAllBtn = document.getElementById("mode-all-btn");
    dom.modeTop5Btn = document.getElementById("mode-top5-btn");
    dom.smartSearchInput = document.getElementById("smart-search-input");
    dom.textSearchInput = document.getElementById("text-search-input");
    dom.filterGroup = document.getElementById("filter-group");
    dom.filterMaterialTypes = document.getElementById("filter-material-types");
    dom.filterAudienceLevels = document.getElementById(
      "filter-audience-levels",
    );
    dom.filterDuration = document.getElementById("filter-duration");
    dom.filterFormats = document.getElementById("filter-formats");
    dom.resetFiltersBtn = document.getElementById("reset-filters-btn");
    dom.top5Section = document.getElementById("top5-section");
    dom.top5Subtitle = document.getElementById("top5-subtitle");
    dom.top5List = document.getElementById("top5-list");
    dom.allProgramsSection = document.getElementById("all-programs-section");
    dom.programsGrid = document.getElementById("programs-grid");
    dom.emptyState = document.getElementById("empty-state");
    dom.editModalBackdrop = document.getElementById("edit-modal-backdrop");
    dom.editModal = document.getElementById("edit-modal");
    dom.editModalTitle = document.getElementById("edit-modal-title");
    dom.modalDeleteBtn = document.getElementById("modal-delete-btn");
    dom.modalDeleteConfirm = document.getElementById("modal-delete-confirm");
    dom.confirmDeleteBtn = document.getElementById("confirm-delete-btn");
    dom.cancelDeleteBtn = document.getElementById("cancel-delete-btn");
    dom.modalCloseBtn = document.getElementById("modal-close-btn");
    dom.modalCancelBtn = document.getElementById("modal-cancel-btn");
    dom.modalSaveBtn = document.getElementById("modal-save-btn");
    dom.modalDirtyConfirm = document.getElementById("modal-dirty-confirm");
    dom.confirmDiscardBtn = document.getElementById("confirm-discard-btn");
    dom.cancelDiscardBtn = document.getElementById("cancel-discard-btn");
    dom.editTitle = document.getElementById("edit-title");
    dom.editCode = document.getElementById("edit-code");
    dom.editAudience = document.getElementById("edit-audience");
    dom.editProgramManager = document.getElementById("edit-program-manager");
    dom.editLeadMethodologist = document.getElementById(
      "edit-lead-methodologist",
    );
    dom.editFormat = document.getElementById("edit-format");
    dom.editGroup = document.getElementById("edit-group");
    dom.editHours = document.getElementById("edit-hours");
    dom.editDays = document.getElementById("edit-days");
    dom.editSummary = document.getElementById("edit-summary");
    dom.editGoalsList = document.getElementById("edit-goals-list");
    dom.editTopicsList = document.getElementById("edit-topics-list");
    dom.editMaterialsList = document.getElementById("edit-materials-list");
    dom.addGoalBtn = document.getElementById("add-goal-btn");
    dom.addTopicBtn = document.getElementById("add-topic-btn");
    dom.addMaterialBtn = document.getElementById("add-material-btn");
    dom.errTitle = document.getElementById("err-title");
    dom.errCode = document.getElementById("err-code");
    dom.errHours = document.getElementById("err-hours");
    dom.errDays = document.getElementById("err-days");
    dom.toastContainer = document.getElementById("toast-container");
  }

  function bindEvents() {
    dom.addProgramBtn.addEventListener("click", () => openEditModal(null));
    dom.importJsonInput.addEventListener("change", handleImportFile);
    dom.openJsonTextBtn.addEventListener("click", () => {
      dom.jsonTextError.textContent = "";
      dom.jsonTextInput.value = "";
      dom.jsonTextModalBackdrop.hidden = false;
      dom.jsonTextInput.focus();
    });
    const closeJsonTextModal = () => {
      dom.jsonTextModalBackdrop.hidden = true;
    };
    dom.jsonTextCloseBtn.addEventListener("click", closeJsonTextModal);
    dom.jsonTextCancelBtn.addEventListener("click", closeJsonTextModal);
    dom.jsonTextModalBackdrop.addEventListener("click", (event) => {
      if (event.target === dom.jsonTextModalBackdrop) closeJsonTextModal();
    });
    dom.jsonTextImportBtn.addEventListener("click", async () => {
      dom.jsonTextError.textContent = "";
      const imported = await importJsonTextValue(dom.jsonTextInput.value);
      if (imported) closeJsonTextModal();
    });
    dom.downloadCsvTemplateBtn.addEventListener("click", downloadCsvTemplate);
    dom.exportJsonBtn.addEventListener("click", handleExportJson);
    dom.themeToggleBtn.addEventListener("click", toggleTheme);

    dom.mobileFilterToggle.addEventListener("click", openMobileSidebar);
    dom.sidebarCloseBtn.addEventListener("click", closeMobileSidebar);
    dom.sidebarBackdrop.addEventListener("click", closeMobileSidebar);

    dom.modeAllBtn.addEventListener("click", () => setMode("all"));
    dom.modeTop5Btn.addEventListener("click", () => setMode("top5"));

    const debouncedSmart = debounce(() => {
      state.smartQuery = dom.smartSearchInput.value;
      if (state.mode !== "top5" && state.smartQuery.trim().length >= 3) {
        setMode("top5");
      } else {
        renderMain();
      }
    }, 250);
    dom.smartSearchInput.addEventListener("input", debouncedSmart);

    const debouncedTextSearch = debounce(() => {
      state.searchQuery = dom.textSearchInput.value;
      renderMain();
    }, 250);
    dom.textSearchInput.addEventListener("input", debouncedTextSearch);

    dom.filterGroup.addEventListener("change", () => {
      state.filters.groupId = dom.filterGroup.value;
      renderMain();
    });

    dom.filterDuration.addEventListener("change", () => {
      state.filters.duration = dom.filterDuration.value;
      renderMain();
    });

    dom.sidebar.addEventListener("change", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || target.type !== "checkbox")
        return;
      const facet = target.dataset.facet;
      if (!facet || !state.filters[facet]) return;
      if (target.checked) {
        state.filters[facet].add(target.value);
      } else {
        state.filters[facet].delete(target.value);
      }
      renderMain();
    });

    dom.resetFiltersBtn.addEventListener("click", resetFilters);

    document
      .getElementById("main-content")
      .addEventListener("click", (event) => {
        const exportButton = event.target.closest(".export-program-docx-btn");
        if (exportButton) {
          exportProgramDocx(exportButton.dataset.programId);
          return;
        }
        const editButton = event.target.closest(".edit-program-btn");
        if (editButton) openEditModal(editButton.dataset.programId);
      });

    dom.modalCloseBtn.addEventListener("click", () => closeEditModal(false));
    dom.modalCancelBtn.addEventListener("click", () => closeEditModal(false));
    dom.modalSaveBtn.addEventListener("click", saveEditModal);
    dom.modalDeleteBtn.addEventListener("click", () => {
      dom.modalDeleteConfirm.hidden = false;
    });
    dom.confirmDeleteBtn.addEventListener("click", deleteEditingProgram);
    dom.cancelDeleteBtn.addEventListener("click", () => {
      dom.modalDeleteConfirm.hidden = true;
    });
    dom.confirmDiscardBtn.addEventListener("click", () => closeEditModal(true));
    dom.cancelDiscardBtn.addEventListener("click", () => {
      dom.modalDirtyConfirm.hidden = true;
    });

    dom.editModalBackdrop.addEventListener("click", (event) => {
      if (event.target === dom.editModalBackdrop) closeEditModal(false);
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !dom.editModalBackdrop.hidden) {
        closeEditModal(false);
      } else if (
        event.key === "Escape" &&
        dom.sidebar.classList.contains("open")
      ) {
        closeMobileSidebar();
      }
      handleModalFocusTrap(event);
    });

    const form = document.getElementById("edit-program-form");
    form.addEventListener("input", (event) => {
      const target = event.target;
      if (target.dataset.goalIdx !== undefined) {
        state.editDraft.content.goals[Number(target.dataset.goalIdx)] =
          target.value;
      } else if (target.dataset.topicTitle !== undefined) {
        state.editDraft.content.topics[
          Number(target.dataset.topicTitle)
        ].title = target.value;
      } else if (target.dataset.matField !== undefined) {
        const [idxStr, field] = target.dataset.matField.split(":");
        state.editDraft.materials[Number(idxStr)][field] = target.value;
      } else if (target.dataset.matArray !== undefined) {
        const [idxStr, field] = target.dataset.matArray.split(":");
        state.editDraft.materials[Number(idxStr)][field] = target.value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }
      markEditDirty();
      refreshEmptyFieldStates();
    });

    form.addEventListener("change", (event) => {
      const target = event.target;
      if (target.dataset.matField !== undefined) {
        const [idxStr, field] = target.dataset.matField.split(":");
        state.editDraft.materials[Number(idxStr)][field] = target.value;
        markEditDirty();
      }
      refreshEmptyFieldStates();
    });

    dom.addGoalBtn.addEventListener("click", () => {
      state.editDraft.content.goals.push("");
      markEditDirty();
      renderGoalsEditor();
    });

    dom.addTopicBtn.addEventListener("click", () => {
      const nextOrder = state.editDraft.content.topics.length + 1;
      state.editDraft.content.topics.push({
        order: nextOrder,
        title: "",
        keywords: [],
      });
      markEditDirty();
      renderTopicsEditor();
    });

    dom.addMaterialBtn.addEventListener("click", () => {
      state.editDraft.materials.push({
        id: generateId("mat"),
        type: "other",
        title: "",
        storage_location: "",
        url: "",
        summary: "",
        key_topics: [],
        exercises: [],
      });
      markEditDirty();
      renderMaterialsEditor();
    });

    form.addEventListener("click", (event) => {
      const btn = event.target.closest("button");
      if (!btn) return;

      if (btn.dataset.removeGoal !== undefined) {
        state.editDraft.content.goals.splice(Number(btn.dataset.removeGoal), 1);
        markEditDirty();
        renderGoalsEditor();
        return;
      }

      if (btn.dataset.chipAdd !== undefined) {
        const key = btn.dataset.chipAdd;
        const input = form.querySelector(`[data-chip-input="${key}"]`);
        const val = input ? input.value.trim() : "";
        if (val && !state.editDraft.tags[key].includes(val)) {
          state.editDraft.tags[key].push(val);
          markEditDirty();
          renderChipsEditor(key);
        }
        return;
      }

      if (btn.dataset.chipRemove !== undefined) {
        const key = btn.dataset.chipRemove;
        const idx = Number(btn.dataset.chipIdx);
        state.editDraft.tags[key].splice(idx, 1);
        markEditDirty();
        renderChipsEditor(key);
        return;
      }

      if (btn.dataset.topicUp !== undefined) {
        const idx = Number(btn.dataset.topicUp);
        if (idx > 0) {
          const topics = state.editDraft.content.topics;
          [topics[idx - 1], topics[idx]] = [topics[idx], topics[idx - 1]];
          markEditDirty();
          renderTopicsEditor();
        }
        return;
      }

      if (btn.dataset.topicDown !== undefined) {
        const idx = Number(btn.dataset.topicDown);
        const topics = state.editDraft.content.topics;
        if (idx < topics.length - 1) {
          [topics[idx + 1], topics[idx]] = [topics[idx], topics[idx + 1]];
          markEditDirty();
          renderTopicsEditor();
        }
        return;
      }

      if (btn.dataset.topicAskDel !== undefined) {
        const box = form.querySelector(
          `[data-topic-confirm="${btn.dataset.topicAskDel}"]`,
        );
        if (box) box.hidden = false;
        return;
      }

      if (btn.dataset.topicCancelDel !== undefined) {
        const box = form.querySelector(
          `[data-topic-confirm="${btn.dataset.topicCancelDel}"]`,
        );
        if (box) box.hidden = true;
        return;
      }

      if (btn.dataset.topicConfirmDel !== undefined) {
        state.editDraft.content.topics.splice(
          Number(btn.dataset.topicConfirmDel),
          1,
        );
        markEditDirty();
        renderTopicsEditor();
        return;
      }

      if (btn.dataset.topicKwAdd !== undefined) {
        const idx = Number(btn.dataset.topicKwAdd);
        const input = form.querySelector(`[data-topic-kw-input="${idx}"]`);
        const val = input ? input.value.trim() : "";
        if (val) {
          const kwList = state.editDraft.content.topics[idx].keywords || [];
          if (!kwList.includes(val)) {
            kwList.push(val);
            state.editDraft.content.topics[idx].keywords = kwList;
            markEditDirty();
            renderTopicsEditor();
          }
        }
        return;
      }

      if (btn.dataset.topicKwRemove !== undefined) {
        const [tIdx, kwIdx] = btn.dataset.topicKwRemove.split(":").map(Number);
        state.editDraft.content.topics[tIdx].keywords.splice(kwIdx, 1);
        markEditDirty();
        renderTopicsEditor();
        return;
      }

      if (btn.dataset.matAskDel !== undefined) {
        const box = form.querySelector(
          `[data-mat-confirm="${btn.dataset.matAskDel}"]`,
        );
        if (box) box.hidden = false;
        return;
      }

      if (btn.dataset.matCancelDel !== undefined) {
        const box = form.querySelector(
          `[data-mat-confirm="${btn.dataset.matCancelDel}"]`,
        );
        if (box) box.hidden = true;
        return;
      }

      if (btn.dataset.matConfirmDel !== undefined) {
        state.editDraft.materials.splice(Number(btn.dataset.matConfirmDel), 1);
        markEditDirty();
        renderMaterialsEditor();
      }
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    cacheDom();
    initTheme();
    bindEvents();
    initData().catch(async (err) => {
      console.error("Не удалось инициализировать Supabase:", err);
      setData(await loadStaticData(), null, false);
      updateEditControls();
      showToast(
        `Не удалось подключиться к Supabase: ${err.message || "ошибка"}`,
        "error",
      );
    });
  });
})();
