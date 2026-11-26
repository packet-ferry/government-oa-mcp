// Trusted workbench assistant panel. All business text uses textContent/value.
(() => {
  "use strict";
  const panel = document.createElement("section");
  panel.className = "assistant-panel view-assistant";
  panel.id = "view-assistant";
  const heading = document.createElement("h2");
  heading.textContent = "个人工作助理";
  panel.append(heading);
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.className = "assistant-status";
  panel.append(status);
  const intro = document.createElement("p");
  intro.className = "muted assistant-intro";
  intro.textContent = "管理录音、核对内容草稿，查看本地提醒与云端资料。";
  heading.after(intro);
  const grid = document.createElement("div");
  grid.className = "assistant-grid";
  panel.append(grid);
  function section(title, description, wide = false) {
    const box = document.createElement("section");
    box.className = "assistant-section" + (wide ? " assistant-wide" : "");
    const h = document.createElement("h3"); h.textContent = title;
    const help = document.createElement("p"); help.className = "muted small"; help.textContent = description;
    box.append(h, help); grid.append(box); return box;
  }
  const audioSection = section("录音导入", "输入已配置的收件箱名称，处理目录中的录音。此功能需先完成 ASR 配置。");
  const contentSection = section("内容与草稿", "读取内容、核对提取结果，确认后入库。", true);
  const reminderSection = section("本地提醒", "查看当前提醒及处理状态。");
  const volumeSection = section("云端分卷", "查看已同步的 Google Docs 文档。此功能需先完成 Google 授权。");
  function button(label, fn) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.onclick = () =>
      Promise.resolve()
        .then(fn)
        .catch((e) => {
          status.textContent = e.message;
        });
    return b;
  }
  async function api(p, body) {
    return window.OA.api(
      "/api/assistant/" + p,
      body === undefined ? {} : { body },
    );
  }
  const inbox = document.createElement("input");
  inbox.placeholder = "已配置的收件箱名称";
  inbox.setAttribute("aria-label", "收件箱名称");
  const audioRow = document.createElement("div");
  audioRow.className = "assistant-actions";
  audioSection.append(audioRow);
  audioRow.append(
    inbox,
    button("处理录音目录", async () => {
      const r = await api("audio/process", { inbox_id: inbox.value });
      status.textContent = "已排队：" + r.job_id;
    }),
  );
  const localBox = document.createElement("details");
  localBox.open = true;
  const localTitle = document.createElement("summary");
  localTitle.textContent = "本地转写";
  const localFile = document.createElement("input");
  localFile.type = "file";
  localFile.accept = ".m4a,.wav,.ogg,audio/mp4,audio/wav,audio/ogg,audio/x-m4a";
  localFile.setAttribute("aria-label", "选择本地转写录音");
  const localStatus = document.createElement("p");
  localStatus.setAttribute("role", "status");
  localStatus.textContent = "支持 14 MB 以内的 M4A、WAV 或 OGG。由 Fun-ASR-Nano 在这台 Mac 上离线处理。";
  const localText = document.createElement("textarea");
  localText.readOnly = true;
  localText.hidden = true;
  localText.setAttribute("aria-label", "本地转写结果");
  let localSaveId = "";
  const localSave = button("保存到内容库", async () => {
    if (!localSaveId) return;
    localSave.disabled = true;
    localFile.disabled = localSend.disabled = true;
    try {
      await api("audio/local/save", { save_id: localSaveId });
      localSaveId = "";
      localSave.hidden = true;
      localStatus.textContent = "已保存到「内容与草稿」，可查看或审核发布。";
      await load();
    } catch (error) {
      localStatus.textContent = (localSaveId ? "保存失败：" : "已保存，但列表刷新失败：") + error.message;
    } finally {
      localFile.disabled = localSend.disabled = localSave.disabled = false;
    }
  });
  localSave.hidden = true;
  localFile.addEventListener("change", () => {
    localSaveId = "";
    localSave.hidden = true;
    localText.value = "";
    localText.hidden = true;
    localStatus.textContent = localFile.files.length ? "录音已选中，点击「开始本地转写」。" : "";
  });
  const localSend = button("开始本地转写", async () => {
    const file = localFile.files[0];
    const format = file?.name.toLowerCase().split(".").pop();
    if (!file || file.size > 14_000_000 || (format !== "m4a" && format !== "wav" && format !== "ogg")) {
      localStatus.textContent = "请选择 14 MB 以内的 M4A、WAV 或 OGG 文件。";
      return;
    }
    localFile.disabled = localSend.disabled = true;
    localSaveId = "";
    localSave.hidden = true;
    localStatus.textContent = "正在本地转写。长录音需要一些时间，请保持页面打开。";
    try {
      const audio = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1]);
        reader.onerror = () => reject(new Error("读取录音文件失败"));
        reader.readAsDataURL(file);
      });
      const result = await api("audio/local", { audio, format, name: file.name });
      localText.value = result.text;
      localSaveId = result.save_id;
      localSave.hidden = false;
      localText.hidden = false;
      localStatus.textContent = "本地转写完成，结果见下方。";
    } catch (error) {
      localStatus.textContent = "本地转写失败：" + error.message;
    } finally {
      localFile.disabled = localSend.disabled = false;
    }
  });
  localBox.append(localTitle, localFile, localSend, localStatus, localText, localSave);
  audioSection.append(localBox);
  const geminiBox = document.createElement("details");
  const geminiTitle = document.createElement("summary");
  geminiTitle.textContent = "Gemini 云端转写";
  const geminiHelp = document.createElement("p");
  geminiHelp.textContent = "仅选择允许发送给 Google 的录音。支持 14 MB 以内的 WAV 或 M4A。较长的 M4A 会在本机自动分段，最长约 60 分钟。";
  const geminiFile = document.createElement("input");
  geminiFile.type = "file";
  geminiFile.accept = ".wav,.m4a,audio/wav,audio/mp4,audio/x-m4a";
  geminiFile.setAttribute("aria-label", "选择 WAV 或 M4A 录音");
  const transcript = document.createElement("textarea");
  transcript.readOnly = true;
  transcript.hidden = true;
  transcript.setAttribute("aria-label", "Gemini 转写结果");
  const startField = document.createElement("label");
  startField.textContent = "M4A 起始段（每段约 6 分钟）";
  const startInput = document.createElement("input");
  startInput.type = "number";
  startInput.min = "1";
  startInput.max = "10";
  startInput.value = "1";
  startField.append(startInput);
  startField.hidden = true;
  let nextSegment = 1;
  let missing = [];
  const geminiStatus = document.createElement("p");
  geminiStatus.setAttribute("role", "status");
  geminiStatus.className = "assistant-status";
  geminiFile.addEventListener("change", () => {
    geminiStatus.textContent = geminiFile.files.length ? "录音已选中，点击「发送给 Gemini 转写」开始。" : "";
    transcript.value = "";
    transcript.hidden = true;
    nextSegment = 1;
    missing = [];
    startInput.value = "1";
    startField.hidden = !geminiFile.files[0]?.name.toLowerCase().endsWith(".m4a");
  });
  const send = button("发送给 Gemini 转写", async () => {
    const file = geminiFile.files[0];
    const format = file?.name.toLowerCase().split(".").pop();
    if (!file || file.size > 14000000 || (format !== "wav" && format !== "m4a"))
      return void (geminiStatus.textContent = "请选择 14 MB 以内的 WAV 或 M4A 文件");
    const startSegment = format === "m4a" ? Number(startInput.value) : 1;
    const previous = startSegment > 1 && startSegment === nextSegment ? transcript.value : "";
    const previousMissing = previous ? missing : [];
    send.disabled = true;
    startInput.disabled = true;
    geminiStatus.textContent = "正在转写。为遵守 Gemini 分钟限额，每段发送至少间隔约 1 分钟，请保持页面打开…";
    geminiFile.disabled = true;
    try {
      const audio = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1]);
        reader.onerror = () => reject(new Error("读取录音文件失败"));
        reader.readAsDataURL(file);
      });
      const result = await api("audio/gemini", { audio, format, startSegment });
      transcript.value = [previous, result.text].filter(Boolean).join("\n\n");
      transcript.hidden = !transcript.value;
      nextSegment = result.nextSegment ?? 1;
      startInput.value = String(nextSegment);
      missing = [...previousMissing, ...(result.missingSegments ?? [])];
      const warnings = [];
      if (missing.length) warnings.push("未取得文字的段：" + missing.join("、"));
      if (result.stopped) warnings.push(result.stopped);
      geminiStatus.textContent = warnings.length ? (transcript.value ? "已保留部分转写。" : "") + warnings.join("。") :
        "Gemini 转写完成，结果见下方。";
      if (result.nextSegment && result.stopped?.includes("HTTP 429"))
        geminiStatus.textContent += "。等配额恢复后，再点击发送即可从该段继续。";
    } catch (error) {
      geminiStatus.textContent = "转写失败：" + error.message;
    } finally {
      geminiFile.disabled = false;
      startInput.disabled = false;
      send.disabled = false;
    }
  });
  const keyInput = document.createElement("input");
  keyInput.type = "password";
  keyInput.autocomplete = "off";
  keyInput.placeholder = "Gemini API Key";
  keyInput.setAttribute("aria-label", "Gemini API Key");
  const saveKey = button("保存 Gemini Key", async () => {
    const key = keyInput.value.trim();
    if (!key) throw new Error("请输入 Gemini API Key");
    await window.OA.api("/api/settings/key", { body: { env: "GEMINI_API_KEY", key } });
    keyInput.value = "";
    status.textContent = "Gemini API Key 已保存到本机。";
  });
  geminiBox.append(geminiTitle, geminiHelp, keyInput, saveKey, geminiFile, startField, send, geminiStatus, transcript);
  audioSection.append(geminiBox);
  const minuteBox = document.createElement("details");
  const minuteTitle = document.createElement("summary");
  minuteTitle.textContent = "导入飞书妙记";
  const minuteLink = document.createElement("input");
  minuteLink.type = "url";
  minuteLink.placeholder = "粘贴飞书妙记链接";
  minuteLink.setAttribute("aria-label", "飞书妙记链接");
  const importButton = button("导入已有逐字稿", async () => {
    importButton.disabled = true;
    status.textContent = "正在读取飞书妙记…";
    try {
      await api("feishu-minutes/import", { url: minuteLink.value.trim() });
      minuteLink.value = "";
      status.textContent = "逐字稿已导入，可在「内容与草稿」查看。";
      await load();
    } finally {
      importButton.disabled = false;
    }
  });
  const minuteActions = document.createElement("div");
  minuteActions.className = "assistant-actions";
  minuteActions.append(minuteLink, importButton);
  minuteBox.append(minuteTitle, minuteActions);
  audioSection.append(minuteBox);
  const list = document.createElement("div");
  list.className = "assistant-results";
  list.textContent = "点击刷新，查看已导入的内容与待核对草稿。";
  contentSection.append(button("刷新内容与草稿", load), list);
  const reminderList = document.createElement("div");
  reminderSection.append(
    button("查看本地提醒", async () => {
      const r = await api("reminders");
      reminderList.replaceChildren();
      if (!r.reminders.length) reminderList.textContent = "暂无本地提醒。";
      for (const row of r.reminders) {
        const p = document.createElement("p");
        p.textContent = `${row.kind}：${row.payload_json}`;
        p.append(
          button("已查看", async () => {
            await api("reminders/ack", { event_id: row.event_id });
            p.remove();
          }),
        );
        reminderList.append(p);
      }
    }),
    reminderList,
  );
  const googleFile = document.createElement("input");
  googleFile.type = "file";
  googleFile.accept = ".json,application/json";
  const googleLabel = document.createElement("label");
  googleLabel.textContent = "Google 桌面应用 OAuth 凭据";
  googleLabel.append(googleFile);
  const googleStatus = document.createElement("p");
  googleStatus.setAttribute("role", "status");
  googleStatus.textContent = "请在运行工作台服务的 Mac 上完成授权。";
  const googleLink = document.createElement("a");
  googleLink.target = "_blank";
  googleLink.rel = "noopener noreferrer";
  googleLink.hidden = true;
  googleLink.textContent = "打开 Google 授权页面";
  const googleSetup = document.createElement("details");
  const googleHeading = document.createElement("summary");
  googleHeading.textContent = "配置 Google Docs";
  googleSetup.append(googleHeading, googleLabel, button("准备授权", async () => {
    const file = googleFile.files[0];
    if (!file || file.size > 16384) throw new Error("请选择有效的 OAuth JSON 文件");
    const result = await api("google/setup", { client: JSON.parse(await file.text()) });
    googleFile.value = "";
    googleLink.href = result.url;
    googleLink.hidden = false;
    googleStatus.textContent = "请打开授权页并确认，然后回来检查状态。";
  }), button("检查授权状态", async () => {
    const result = await api("google/setup");
    googleLink.hidden = !result.url;
    if (result.url) googleLink.href = result.url;
    else googleLink.removeAttribute("href");
    googleStatus.textContent = (result.pending ? "请点击「打开 Google 授权页面」继续。" :
      result.authorized ? "本机已保存授权凭据。" :
      "尚未保存授权凭据。点击「准备授权」开始。") +
      (result.sync_enabled ? "工作台同步已启用。" : "同步服务尚未配置启用。");
  }), googleLink, googleStatus);
  volumeSection.append(googleSetup);
  const volumes = document.createElement("div");
  volumeSection.append(
    button("查看云端分卷", async () => {
      const r = await api("volumes");
      volumes.replaceChildren();
      const collections = new Set([...(r.collections ?? []), ...r.volumes.map(v => v.collection)]);
      for (const name of collections) {
        const group = document.createElement("section");
        const title = document.createElement("h4");
        title.textContent = name;
        group.append(title);
        const matches = r.volumes.filter(v => v.collection === name);
        if (!matches.length) {
          const empty = document.createElement("p");
          empty.className = "small muted";
          empty.textContent = "首次发布时自动创建第 1 卷。";
          group.append(empty);
        }
        for (const v of matches) {
          const p = document.createElement("p");
          p.textContent = `第 ${v.seq} 卷：${v.status}`;
          if (v.document_id) {
            const a = document.createElement("a");
            a.textContent = "打开 Google Docs";
            a.href =
              "https://docs.google.com/document/d/" +
              encodeURIComponent(v.document_id) +
              "/edit";
            a.target = "_blank";
            a.rel = "noopener";
            p.append(" ", a);
          }
          group.append(p);
        }
        volumes.append(group);
      }
    }),
    volumes,
  );
  function field(parent,label,value,onChange,type="text") {
    const wrap=document.createElement("label");wrap.className="assistant-field";wrap.textContent=label;
    const input=document.createElement(type==="textarea"?"textarea":"input");if(type!=="textarea")input.type=type;input.value=value||"";input.setAttribute("aria-label",label);input.oninput=()=>onChange(input.value);wrap.append(input);parent.append(wrap);return input;
  }
  function displayVersion(v) {return v.title+"\n"+v.chunks.map(c=>`[${c.unit_id}] ${c.raw_text}`).join("\n\n");}
  function displayRelease(p) {return `${p.collection ? "集合：" + p.collection + "\n" : ""}标题：${p.title}\n时间：${p.time}\n业务分类：${p.domains.join("、")}\n来源：${p.source}\n关键词：${p.keywords.join("、")}\n\n${p.text}`;}
  function editDraft(parent,draft) {
    field(parent,"摘要",draft.summary,v=>draft.summary=v,"textarea");
    for(const t of draft.tasks){const box=document.createElement("fieldset"),legend=document.createElement("legend");legend.textContent="交办事项";box.append(legend);field(box,"事项",t.item,v=>t.item=v);field(box,"责任单位（顿号分隔）",t.units.join("、"),v=>t.units=v.split(/[、,，]/).map(x=>x.trim()).filter(Boolean));field(box,"完成日期",t.deadline,v=>t.deadline=v||null,"date");const quote=document.createElement("p");quote.textContent="原文依据："+t.quote;box.append(quote);const cb=document.createElement("input");cb.type="checkbox";cb.checked=!t.uncertain;cb.onchange=()=>t.uncertain=!cb.checked;const label=document.createElement("label");label.append(cb,"已核对责任与期限");box.append(label);parent.append(box);}
    for(const m of draft.meetings){const box=document.createElement("fieldset");field(box,"会议名称",m.title,v=>m.title=v);field(box,"会议日期",m.date,v=>m.date=v||null,"date");field(box,"开始时间（含时区）",m.startAt,v=>m.startAt=v||null);field(box,"结束时间（含时区）",m.endAt,v=>m.endAt=v||null);const quote=document.createElement("p");quote.textContent="原文依据："+m.quote;box.append(quote);const cb=document.createElement("input");cb.type="checkbox";cb.checked=!m.uncertain;cb.onchange=()=>m.uncertain=!cb.checked;const label=document.createElement("label");label.append(cb,"已核对会议安排");box.append(label);parent.append(box);}
    for(const note of [...draft.needsHumanCheck]){const label=document.createElement("label"),cb=document.createElement("input");cb.type="checkbox";cb.onchange=()=>{draft.needsHumanCheck=cb.checked?draft.needsHumanCheck.filter(x=>x!==note):[...draft.needsHumanCheck,note];};label.append(cb,"已核对："+note);parent.append(label);}
    return ()=>draft;
  }
  function recordingAnalysis(getAnalysis, versionId, publish, onAnalyzed) {
    const panel = document.createElement("details");
    const label = document.createElement("summary");
    label.textContent = "2. 智能分析";
    const notice = document.createElement("p");
    notice.setAttribute("role", "status");
    notice.textContent = "点击分析会将这条逐字稿发送给 Antigravity。";
    const suggestions = document.createElement("details");
    suggestions.hidden = true;
    const suggestionsTitle = document.createElement("summary");
    suggestionsTitle.textContent = "3. 处理建议";
    const options = document.createElement("div");
    suggestions.append(suggestionsTitle, options);
    const analyze = button("发送逐字稿给 Antigravity 分析", async () => {
      analyze.disabled = true;
      notice.textContent = "正在分析逐字稿…";
      options.replaceChildren();
      try {
        const result = await getAnalysis();
        notice.textContent = "分析完成，请选择后续处理。";
        const tasks = document.createElement("fieldset");
        const taskLegend = document.createElement("legend");
        taskLegend.textContent = result.tasks.length ? "建议增加督办" : "未找到可核对的督办事项";
        const taskReason = document.createElement("p");
        taskReason.textContent = result.taskReason + (result.omittedTasks ? " 有些建议未找到对应原话，已略过。" : "");
        tasks.append(taskLegend, taskReason);
        const choices = result.tasks.map(task => {
          const row = document.createElement("label");
          const select = document.createElement("input");
          select.type = "checkbox";
          row.append(select, task.item + "｜依据：" + task.quote);
          tasks.append(row);
          return { task, select };
        });
        if (choices.length) {
          const stage = button("生成所选督办草稿", async () => {
            const selected = choices.filter(x => x.select.checked).map(x => x.task);
            if (!selected.length) {
              notice.textContent = "请勾选要加入草稿的事项。";
              return;
            }
            stage.disabled = true;
            try {
              await api("recordings/task-draft", { version_id: versionId, tasks: selected });
              notice.textContent = "督办草稿已生成。完成录音处理后，可刷新「内容与草稿」核对并确认。";
            } catch (error) {
              notice.textContent = "生成草稿失败：" + error.message;
            } finally {
              stage.disabled = false;
            }
          });
          tasks.append(stage);
        }
        const minutes = document.createElement("details");
        const minutesTitle = document.createElement("summary");
        minutesTitle.textContent = result.minutes.recommended ? "建议形成会议纪要" : "建议不单独形成会议纪要";
        const minutesReason = document.createElement("p");
        minutesReason.textContent = result.minutes.reason;
        minutes.append(minutesTitle, minutesReason);
        if (result.minutes.draft) {
          const draft = document.createElement("textarea");
          draft.value = result.minutes.draft;
          draft.setAttribute("aria-label", "会议纪要草稿，可编辑和复制");
          minutes.append(draft);
        }
        const kb = document.createElement("section");
        const kbTitle = document.createElement("h4");
        kbTitle.textContent = result.knowledge.recommended ? "建议收录到知识库" : "建议不单独收录到知识库";
        const kbReason = document.createElement("p");
        kbReason.textContent = result.knowledge.reason;
        kb.append(kbTitle, kbReason, button("继续到第 4 步：入库到 Google Docs", () => {
          publish.open = true;
          publish.querySelector("summary").focus();
          publish.scrollIntoView({ block: "nearest" });
        }));
        options.append(tasks, minutes, kb);
        onAnalyzed(result);
        suggestions.hidden = false;
        suggestions.open = true;
      } catch (error) {
        notice.textContent = "分析失败：" + error.message;
      } finally {
        analyze.disabled = false;
      }
    });
    panel.append(label, notice, analyze);
    return { panel, suggestions };
  }
  function oaCardPublication(parent, card) {
    if (!card.card || card.archive_status === "excluded" ||
        !["ready", "submit_failed", "submitted"].includes(card.status)) return;
    const box = document.createElement("details");
    const heading = document.createElement("summary");
    heading.textContent = "整理并发布到 Google Docs";
    const note = document.createElement("p");
    note.className = "small muted";
    note.textContent = "正文预填批阅摘要。请核对或补充适合同步的内容，政策依据可填写准确条文和文号。";
    const fields = document.createElement("div");
    const preview = document.createElement("div");
    const state = document.createElement("p");
    state.setAttribute("role", "status");
    let revision = 0;
    const changed = () => { revision += 1; preview.replaceChildren(); };
    const collectionLabel = document.createElement("label");
    collectionLabel.textContent = "发布集合";
    const collection = document.createElement("select");
    for (const name of ["政策与办事依据", "OA 公文与办理记录"]) {
      const option = document.createElement("option");
      option.value = option.textContent = name;
      collection.append(option);
    }
    collection.value = card.archive?.handling?.includes("policy") ? "政策与办事依据" : "OA 公文与办理记录";
    collection.onchange = changed;
    collectionLabel.append(collection);
    fields.append(collectionLabel);
    const title = field(fields, "标题", card.title, changed);
    const time = field(fields, "时间", card.received_at, changed);
    const source = field(fields, "来源", card.sender || "OA 公文", changed);
    const domains = field(fields, "业务分类（顿号分隔）", (card.archive?.domains ?? []).join("、"), changed);
    const keywords = field(fields, "关键词（顿号分隔）", "", changed);
    const summary = card.card.summary;
    const initial = card.status === "submitted" && card.final_opinion
      ? summary + "\n\n已提交意见：\n" + card.final_opinion : summary;
    const content = field(fields, "发布正文", initial, changed, "textarea");
    const items = input => input.value.split(/[、，,]/).map(x => x.trim()).filter(Boolean);
    const prepare = button("预览发布内容", async () => {
      const stamp = revision;
      prepare.disabled = true;
      preview.replaceChildren();
      state.textContent = "正在生成发布预览…";
      try {
        const reply = await api("releases/prepare-oa-card", {
          card_id: card.card_id,
          payload: {
            collection: collection.value, title: title.value, time: time.value, source: source.value,
            domains: items(domains), keywords: items(keywords), text: content.value,
          },
        });
        if (stamp !== revision) {
          state.textContent = "字段已修改，请重新预览。";
          return;
        }
        const pre = document.createElement("pre");
        pre.textContent = displayRelease(reply.payload);
        preview.append(...releaseApproval("确认同步到 Google Docs", reply.release_id, reply.hash), pre);
        state.textContent = "请核对预览，再确认同步。";
      } catch (error) {
        state.textContent = "无法生成预览：" + error.message;
      } finally {
        prepare.disabled = false;
      }
    });
    box.append(heading, note, fields, prepare, state, preview);
    parent.append(box);
  }
  function releaseApproval(label, releaseId, hash, existingJobId) {
    const notice = document.createElement("p");
    notice.setAttribute("role", "status");
    async function showProgress(jobId) {
      notice.textContent = "已加入同步队列，正在等待 Google Docs。";
      if (!jobId) return;
      try { await watchSync(jobId, notice); }
      catch { notice.textContent = "暂时无法读取同步状态，可稍后查看云端分卷。"; }
    }
    const approve = button(label, async () => {
      approve.disabled = true;
      notice.textContent = "正在提交同步任务…";
      let job;
      try { job = await api("releases/approve", { release_id: releaseId, hash }); }
      catch (error) {
        approve.disabled = false;
        notice.textContent = "提交失败：" + error.message;
        return;
      }
      await showProgress(job?.job_id);
    });
    if (existingJobId) {
      approve.hidden = true;
      queueMicrotask(() => void showProgress(existingJobId));
    }
    return [approve, notice];
  }
  async function watchSync(jobId, notice) {
    for (let attempt = 0; attempt < 30 && notice.isConnected; attempt++) {
      const result = await api("sync-status/" + jobId);
      if (result.status === "synced") {
        notice.textContent = "已同步到 Google Docs。";
        for (const volume of result.volumes) {
          const link = document.createElement("a");
          link.href = "https://docs.google.com/document/d/" + encodeURIComponent(volume.document_id) + "/edit";
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = "打开第 " + volume.seq + " 卷";
          notice.append(" ", link);
        }
        return;
      }
      if (["failed", "uncertain"].includes(result.status)) {
        notice.textContent = "同步需要检查" + (result.error_code ? "（" + result.error_code + "）" : "。");
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    notice.textContent = "同步仍在后台进行，可稍后查看云端分卷。";
  }
  function releaseForm(parent) {const p={title:"",time:"",domains:[],source:"",keywords:[],text:""};field(parent,"公开标题","",v=>p.title=v);field(parent,"公开时间","",v=>p.time=v);field(parent,"业务分类（顿号分隔）","",v=>p.domains=v.split("、").filter(Boolean));field(parent,"公开来源","",v=>p.source=v);field(parent,"关键词（顿号分隔）","",v=>p.keywords=v.split("、").filter(Boolean));field(parent,"脱敏正文","",v=>p.text=v,"textarea");return ()=>p;}
  async function load() {
    const r = await api("contents");
    list.replaceChildren();
    if (!r.drafts.length && !(r.releases || []).length && !r.contents.length) list.textContent = "暂无内容或草稿。导入录音或归档材料后可在这里查看。";
    for (const d of r.drafts) {
      const card = document.createElement("details");
      const title = document.createElement("summary");
      title.textContent = `提取草稿 ${d.draft_id} · ${d.status}`;
      card.append(title);
      card.append(
        button("阅读与核对", async () => {
          const v = await api("drafts/" + d.draft_id);
          const raw = await api("versions/" + v.version_id);
          const evidence = document.createElement("pre");
          evidence.textContent = displayVersion(raw);
          const edit = document.createElement("div");
          const currentDraft=editDraft(edit,JSON.parse(v.result_json));
          let hash = v.draft_hash;
          card.append(
            evidence,
            edit,
            button("保存核对结果", async () => {
              const result = await api("drafts/edit", {
                draft_id: d.draft_id,
                hash,
                draft: currentDraft(),
              });
              hash = result.hash;
              status.textContent = "已保存，尚未确认入库";
            }),
            button("确认此版本并入库", async () => {
              await api("drafts/confirm", { draft_id: d.draft_id, hash });
              status.textContent = "已确认入库";
              await load();
            }),
          );
        }),
      );
      list.append(card);
    }
    for (const release of r.releases || []) {
      const box = document.createElement("details"),
        summary = document.createElement("summary");
      summary.textContent = `发布草稿 ${release.release_id} · ${release.status}`;
      const previewArea = document.createElement("div");
      box.append(
        summary,
        button("读取待发布版本", async () => {
          const record = await api("releases/" + release.release_id);
          const pre = document.createElement("pre");
          pre.textContent = displayRelease(JSON.parse(record.payload_json));
          previewArea.replaceChildren(pre, ...releaseApproval(
            "批准此版本并同步", release.release_id, record.content_hash, record.sync_job_id,
          ));
        }),
        previewArea,
      );
      list.append(box);
    }
    for (const c of r.contents) {
      const box = document.createElement("details"),
        title = document.createElement("summary");
      title.textContent = c.title;
      const isTranscript = c.kind === "audio" || c.kind === "feishu-minutes";
      let analysisStep;
      const bodyArea = document.createElement("div");
      const read = button(isTranscript ? "1. 读取正文" : "读取正文", async () => {
          read.disabled = true;
          try {
          const v = await api("versions/" + c.version_id);
          const pre = document.createElement("pre");
          pre.textContent = displayVersion(v);
          if (v.kind === "feishu-minutes") {
            const link = document.createElement("a");
            link.href = JSON.parse(v.metadata_json).sourceUrl;
            link.textContent = "打开飞书妙记原文";
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            bodyArea.replaceChildren(link, pre);
          } else {
            bodyArea.replaceChildren(pre);
          }
          if (analysisStep) {
            analysisStep.hidden = false;
            analysisStep.open = true;
          }
          } finally {
            read.disabled = false;
          }
        });
      box.append(title, read, bodyArea);
      const publish = document.createElement("details");
      const label = document.createElement("summary");
      label.textContent = isTranscript ? "4. 入库到 Google Docs" : "发布到 Google Docs";
      publish.hidden = isTranscript;
      publish.append(label);
      const previewArea = document.createElement("div");
      let analysis;
      const getAnalysis = () => analysis ??= api("recordings/analyze", { version_id: c.version_id }).catch(error => {
        analysis = undefined;
        throw error;
      });
      let prepare;
      let publicationRevision = 0;
      const collectionLabel = document.createElement("label");
      collectionLabel.className = "assistant-field";
      collectionLabel.textContent = "发布集合";
      const collection = document.createElement("select");
      for (const name of r.collections ?? []) {
        const option = document.createElement("option");
        option.value = option.textContent = name;
        collection.append(option);
      }
      collection.value = c.collection;
      collection.onchange = () => {
        publicationRevision += 1;
        previewArea.replaceChildren();
      };
      collectionLabel.append(collection);
      if (r.collections?.length) publish.append(collectionLabel);
      let applyPublicationAdvice;
      if (isTranscript) {
        const fields = document.createElement("div");
        const defaults = c.publication;
        const clearPreview = () => {
          publicationRevision += 1;
          previewArea.replaceChildren();
        };
        const titleInput = field(fields, "标题", defaults.title, clearPreview);
        const timeInput = field(fields, "时间", defaults.time, clearPreview);
        const domainsInput = field(fields, "业务分类（顿号分隔）", "", clearPreview);
        const sourceInput = field(fields, "来源", defaults.source, clearPreview);
        const keywordsInput = field(fields, "关键词（顿号分隔）", "", clearPreview);
        applyPublicationAdvice = result => {
          titleInput.value = defaults.date + " " + result.publication.title;
          domainsInput.value = result.publication.domains.join("、");
          keywordsInput.value = result.publication.keywords.join("、");
          clearPreview();
          publish.hidden = false;
        };
        const help = document.createElement("p");
        help.className = "small muted";
        help.textContent = "核对自动填好的字段，再点击「预览发布内容」并确认同步。";
        publish.append(help, fields);
        const items = input => input.value.split(/[、，,]/).map(s => s.trim()).filter(Boolean);
        prepare = () => api("releases/prepare-transcript", {
          version_id: c.version_id,
          metadata: {
            collection: collection.value || undefined,
            title: titleInput.value, time: timeInput.value, source: sourceInput.value,
            domains: items(domainsInput), keywords: items(keywordsInput),
          },
        });
      } else {
        publish.append(button("生成脱敏草稿", async () => {
          const r = await api("releases/propose", { version_id: c.version_id });
          status.textContent = "已排队，刷新后审核发布草稿：" + r.job_id;
        }));
        const fields = document.createElement("div");
        const getPayload = releaseForm(fields);
        publish.append(fields);
        prepare = () => api("releases/prepare", { version_id: c.version_id, payload: { ...getPayload(), collection: collection.value || undefined } });
      }
      const previewStatus = document.createElement("p");
      previewStatus.setAttribute("role", "status");
      const previewButton = button(isTranscript ? "预览发布内容" : "预览脱敏发布版本", async () => {
        previewButton.disabled = true;
        previewArea.replaceChildren();
        const revision = publicationRevision;
        previewStatus.textContent = "正在生成发布预览…";
        try {
          const r = await prepare();
          if (revision !== publicationRevision) {
            previewStatus.textContent = "字段已修改，请重新预览。";
            return;
          }
          const preview = document.createElement("pre");
          preview.textContent = displayRelease(r.payload);
          previewStatus.textContent = "请核对下方内容，再确认同步。";
          previewArea.append(...releaseApproval(
            "确认同步到 Google Docs", r.release_id, r.hash,
          ), preview);
        } catch (error) {
          previewStatus.textContent = "无法生成预览：" + error.message;
        } finally {
          previewButton.disabled = false;
        }
      });
      publish.append(previewButton, previewStatus, previewArea);
      if (isTranscript) {
        const workflow = recordingAnalysis(getAnalysis, c.version_id, publish, applyPublicationAdvice);
        analysisStep = workflow.panel;
        analysisStep.hidden = true;
        box.append(analysisStep, workflow.suggestions, publish);
      } else {
        box.append(publish);
      }
      list.append(box);
    }
  }
  window.OAAssistant = { oaCardPublication };
  document.addEventListener("DOMContentLoaded", () => {
    document.querySelector("#status-bar").after(panel);
  });
})();
