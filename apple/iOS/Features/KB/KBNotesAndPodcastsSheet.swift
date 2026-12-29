import AVFoundation
import SwiftUI

@MainActor
final class KBPodcastAudioController: ObservableObject {
    @Published var playingEpisodeId: String?
    @Published var isPlaying = false
    @Published var loadingEpisodeId: String?
    @Published var currentTime: TimeInterval = 0
    @Published var duration: TimeInterval = 0

    private var player: AVAudioPlayer?
    private var timer: Timer?

    func togglePlay(episodeId: String, fetchAudio: () async throws -> Data) async throws {
        if playingEpisodeId == episodeId, let p = player {
            if p.isPlaying {
                p.pause()
                isPlaying = false
            } else {
                p.play()
                isPlaying = true
            }
            return
        }
        stop()
        loadingEpisodeId = episodeId
        defer { loadingEpisodeId = nil }
        let data = try await fetchAudio()
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
        try? AVAudioSession.sharedInstance().setActive(true)
        #endif
        let p = try AVAudioPlayer(data: data)
        p.prepareToPlay()
        p.play()
        player = p
        playingEpisodeId = episodeId
        duration = p.duration
        currentTime = 0
        isPlaying = true
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, let pl = self.player else { return }
                self.currentTime = pl.currentTime
                self.isPlaying = pl.isPlaying
            }
        }
    }

    func seek(by delta: TimeInterval) {
        guard let p = player else { return }
        p.currentTime = max(0, min(p.duration, p.currentTime + delta))
        currentTime = p.currentTime
    }

    func stop() {
        timer?.invalidate()
        timer = nil
        player?.stop()
        player = nil
        playingEpisodeId = nil
        isPlaying = false
        currentTime = 0
        duration = 0
    }
}

struct KBNotesAndPodcastsSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.oaTokens) private var tokens
    @Environment(\.dismiss) private var dismiss

    let notebookId: String?
    let selectedSourceIds: [String]
    let onSourcesChanged: () async -> Void

    @State private var tab = "notes"
    @State private var notes: [KBNote] = []
    @State private var episodes: [KBPodcastEpisode] = []
    @State private var noteTitle = ""
    @State private var noteContent = ""
    @State private var showNewNote = false
    @State private var podTitle = ""
    @State private var podInstructions = ""
    @State private var busy = false
    @StateObject private var audio = KBPodcastAudioController()

    var body: some View {
        NavigationStack {
            ZStack {
                tokens.bg.ignoresSafeArea()
                VStack(spacing: 0) {
                    Picker("子视图", selection: $tab) {
                        Text("笔记沉淀 (\(notes.count))").tag("notes")
                        Text("音频播客 (\(episodes.count))").tag("podcasts")
                    }
                    .pickerStyle(.segmented)
                    .padding(14)

                    if tab == "notes" {
                        notesView
                    } else {
                        podcastsView
                    }
                }
            }
            .navigationTitle("笔记与音频播客")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") {
                        audio.stop()
                        dismiss()
                    }
                }
            }
            .task {
                await reload()
            }
            .onDisappear {
                audio.stop()
            }
        }
    }

    private var notesView: some View {
        List {
            if let nbId = notebookId {
                Section {
                    Button {
                        showNewNote.toggle()
                    } label: {
                        Label("新建笔记", systemImage: "square.and.pencil")
                    }
                    .listRowBackground(tokens.surface)

                    if showNewNote {
                        TextField("笔记标题", text: $noteTitle)
                        TextEditor(text: $noteContent).frame(minHeight: 100)
                        Button(busy ? "保存中…" : "保存笔记") {
                            Task {
                                busy = true
                                defer { busy = false }
                                await model.run {
                                    _ = try await model.api.kbCreateNote(notebookId: nbId, title: noteTitle, content: noteContent, noteType: "human")
                                    noteTitle = ""
                                    noteContent = ""
                                    showNewNote = false
                                    await reload()
                                    model.showToast("已保存笔记", tone: .ok)
                                }
                            }
                        }
                        .buttonStyle(OAPrimaryButtonStyle(compact: true))
                        .disabled(busy)
                    }
                }
            } else {
                Section {
                    Text("请先选择具体笔记本，再管理或反向转源笔记。")
                        .foregroundStyle(tokens.muted)
                        .listRowBackground(tokens.surface)
                }
            }

            Section("已沉淀笔记") {
                if notes.isEmpty {
                    Text("暂无笔记").foregroundStyle(tokens.muted)
                } else {
                    ForEach(notes) { n in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(n.title).font(OATypography.cardTitle).foregroundStyle(tokens.fg)
                            Text(n.content).font(OATypography.small).foregroundStyle(tokens.fg2).lineLimit(5)
                            HStack(spacing: 8) {
                                if let nbId = notebookId {
                                    Button("转为来源") {
                                        Task {
                                            await model.run {
                                                _ = try await model.api.kbPromoteNote(noteId: n.id, notebookId: nbId)
                                                model.showToast("笔记已作为新来源加入笔记本", tone: .ok)
                                                await onSourcesChanged()
                                            }
                                        }
                                    }
                                    .buttonStyle(OAGhostButtonStyle(compact: true))
                                }
                                Button("删除") {
                                    Task {
                                        await model.run {
                                            _ = try await model.api.kbDeleteNote(noteId: n.id)
                                            await reload()
                                        }
                                    }
                                }
                                .buttonStyle(OADangerButtonStyle(compact: true))
                            }
                        }
                        .padding(.vertical, 4)
                        .listRowBackground(tokens.surface)
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
    }

    private var podcastsView: some View {
        List {
            Section("生成专题音频播客（通勤听）") {
                TextField("播客标题，如：物业新规要点解读", text: $podTitle)
                TextField("侧重点（可选）", text: $podInstructions)
                HStack(spacing: 8) {
                    Button(busy ? "提交中…" : "生成播客") {
                        Task {
                            busy = true
                            defer { busy = false }
                            await model.run {
                                let name = podTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                                _ = try await model.api.kbGeneratePodcast(
                                    notebookId: notebookId,
                                    sourceIds: selectedSourceIds.isEmpty ? nil : selectedSourceIds,
                                    episodeName: name.isEmpty ? "知识库语音简报" : name,
                                    instructions: podInstructions.isEmpty ? nil : podInstructions
                                )
                                podTitle = ""
                                podInstructions = ""
                                model.showToast("已提交播客生成任务", tone: .ok)
                                await reload()
                            }
                        }
                    }
                    .buttonStyle(OAPrimaryButtonStyle(compact: true))
                    .disabled(busy)

                    Button("刷新") {
                        Task { await reload() }
                    }
                    .buttonStyle(OAGhostButtonStyle(compact: true))
                }
                .listRowBackground(tokens.surface)
            }

            Section("播客列表") {
                if episodes.isEmpty {
                    Text("暂无音频播客").foregroundStyle(tokens.muted)
                } else {
                    ForEach(episodes) { ep in
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text(ep.name).font(OATypography.cardTitle).foregroundStyle(tokens.fg)
                                Spacer()
                                Text(ep.status == "completed" ? "已就绪" : ep.status == "failed" ? "失败" : "生成中")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(ep.status == "completed" ? tokens.okSoft : ep.status == "failed" ? tokens.badSoft : tokens.warnSoft)
                                    .foregroundStyle(ep.status == "completed" ? tokens.ok : ep.status == "failed" ? tokens.bad : tokens.warn)
                                    .clipShape(Capsule())
                            }
                            if let err = ep.error, !err.isEmpty {
                                Text(err).font(OATypography.meta).foregroundStyle(tokens.bad)
                            }
                            if ep.audio_available {
                                HStack(spacing: 10) {
                                    Button {
                                        Task {
                                            await model.run {
                                                try await audio.togglePlay(episodeId: ep.id) {
                                                    try await model.api.kbPodcastAudioData(episodeId: ep.id)
                                                }
                                            }
                                        }
                                    } label: {
                                        if audio.loadingEpisodeId == ep.id {
                                            ProgressView().controlSize(.small)
                                        } else {
                                            Label(
                                                audio.playingEpisodeId == ep.id && audio.isPlaying ? "暂停" : "播放",
                                                systemImage: audio.playingEpisodeId == ep.id && audio.isPlaying ? "pause.fill" : "play.fill"
                                            )
                                        }
                                    }
                                    .buttonStyle(OAPrimaryButtonStyle(compact: true))

                                    if audio.playingEpisodeId == ep.id {
                                        Button("-15s") { audio.seek(by: -15) }
                                            .buttonStyle(OAGhostButtonStyle(compact: true))
                                        Button("+15s") { audio.seek(by: 15) }
                                            .buttonStyle(OAGhostButtonStyle(compact: true))
                                        Spacer()
                                        Text("\(Int(audio.currentTime))s / \(Int(audio.duration))s")
                                            .font(OATypography.meta.monospacedDigit())
                                            .foregroundStyle(tokens.muted)
                                    }
                                }
                            }
                        }
                        .padding(.vertical, 4)
                        .listRowBackground(tokens.surface)
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
    }

    private func reload() async {
        if let nbId = notebookId, let r = try? await model.api.kbNotes(notebookId: nbId) {
            notes = r.notes
        } else {
            notes = []
        }
        if let p = try? await model.api.kbPodcasts() {
            episodes = p.episodes
        }
    }
}
