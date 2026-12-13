import AppKit
import Foundation
import Observation
import UniformTypeIdentifiers

enum ExcalidrawDocumentPersistenceError: Error, LocalizedError {
    case noLocalSource
    case readonlySource
    case invalidExtension
    case fileExists

    var errorDescription: String? {
        switch self {
        case .noLocalSource:
            "Nenhuma pasta local aberta."
        case .readonlySource:
            "Fonte atual esta em modo somente leitura."
        case .invalidExtension:
            "Arquivo precisa ser .excalidraw ou .excalidraw.md."
        case .fileExists:
            "Arquivo ja existe."
        }
    }
}

@MainActor
@Observable
final class WikiAppStore {
    var index: WikiIndex = .empty
    var selectedPageID: String?
    var selectedTab: WikiTab = .dashboard
    var searchText = ""
    var isLoading = false
    var statusMessage = "Abra uma pasta com Markdown ou Excalidraw."
    var errorMessage: String?
    var showSearchPalette = false
    var sourceMode: WikiSourceMode = .none

    var serverMode: PocketWikiServerMode = .localMac
    var serverStatus: PocketWikiServerStatus = .stopped
    var serverConfiguration = PocketWikiServerConfiguration.load()
    var serverLogs: [PocketWikiServerLogEntry] = []
    var addonAlert: PocketAddonAlert?
    var remoteServerURLText = UserDefaults.standard.string(forKey: "PocketWikiMac.remoteServerURL") ?? "http://pocketwiki.local"
    var remoteConnectionMessage = "Nenhum servidor remoto conectado."
    var remoteMCPEvidence: PocketWikiMCPEvidenceStatus?
    var localAIAPIKey = ""
    var localAIRuntimeAPIKey = ""
    var localAIConfiguredModelID = ""
    var localAIRuntimeTokenLoaded = false
    var middlewareAuthClientToken = ""
    var middlewareAuthRuntimeTokenLoaded = false
    var middlewareAuthRuntimeMode: MiddlewareAuthAddonMode = .automatic {
        didSet {
            UserDefaults.standard.set(
                middlewareAuthRuntimeMode.rawValue,
                forKey: "PocketWikiMac.middlewareAuth.addonMode"
            )
        }
    }
    var pocketKernelRuntimeMode: PocketKernelAddonMode = .automatic {
        didSet {
            UserDefaults.standard.set(
                pocketKernelRuntimeMode.rawValue,
                forKey: "PocketWikiMac.pocketKernel.addonMode"
            )
        }
    }
    var middlewareAuthAddon = MiddlewareAuthAddonManager()
    var pocketKernelAddon = PocketKernelAddonManager()
    var localAIChatSession = LocalAIChatSession()

    private let folderPicker: WikiFolderPicker
    private let bookmarkStore: WikiBookmarkStore
    private let indexer: WikiIndexer
    private let remoteClient: RemoteWikiClient
    private let externalMiddlewareTokenStore: ExternalMiddlewareTokenStore
    private var currentSourceURL: URL?
    private var currentFiles: [WikiFile] = []
    private var sourceLoadGeneration = 0
    private var contentSnapshotGeneration = 0
    private var localServer: PocketWikiHTTPServer?
    private var pendingAddonAlerts: [PocketAddonAlert] = []
    private var lastAddonStatusSignature: [PocketAddonService: String] = [:]
    private var lastAddonUpdateSignature: [PocketAddonService: String] = [:]
    private var availableAddonRelease: CanonicalRelease?

    init(
        folderPicker: WikiFolderPicker = WikiFolderPicker(),
        bookmarkStore: WikiBookmarkStore = WikiBookmarkStore(),
        indexer: WikiIndexer = WikiIndexer(),
        remoteClient: RemoteWikiClient = RemoteWikiClient()
    ) {
        self.folderPicker = folderPicker
        self.bookmarkStore = bookmarkStore
        self.indexer = indexer
        self.remoteClient = remoteClient
        self.externalMiddlewareTokenStore = ExternalMiddlewareTokenStore()
        let configuredMode = serverConfiguration.middlewareAuthAddonMode
        let persistedMode = UserDefaults.standard.string(forKey: "PocketWikiMac.middlewareAuth.addonMode")
        middlewareAuthRuntimeMode = persistedMode.map(MiddlewareAuthAddonMode.parse) ?? configuredMode
        middlewareAuthClientToken = externalMiddlewareTokenStore.load(
            baseURL: serverConfiguration.middlewareAuthBaseURL
        ) ?? serverConfiguration.middlewareAuthClientToken
        let configuredKernelMode = serverConfiguration.pocketKernelAddonMode
        let persistedKernelMode = UserDefaults.standard.string(forKey: "PocketWikiMac.pocketKernel.addonMode")
        pocketKernelRuntimeMode = persistedKernelMode.map(PocketKernelAddonMode.parse) ?? configuredKernelMode
        middlewareAuthAddon.setEventHandler { [weak self] event in
            self?.handleAddonEvent(event)
        }
        pocketKernelAddon.setEventHandler { [weak self] event in
            self?.handleAddonEvent(event)
        }
    }

    func ensureMiddlewareAuthAddon(baseURL: String) async {
        var configuration = serverConfiguration
        configuration.middlewareAuthAddonMode = middlewareAuthRuntimeMode
        if let saved = externalMiddlewareTokenStore.load(baseURL: baseURL),
           middlewareAuthClientToken.isEmpty || middlewareAuthClientToken == serverConfiguration.middlewareAuthClientToken {
            configuration.middlewareAuthClientToken = saved
            middlewareAuthClientToken = saved
        } else if !middlewareAuthClientToken.isEmpty {
            configuration.middlewareAuthClientToken = middlewareAuthClientToken
        }
        await middlewareAuthAddon.start(configuration: configuration, baseURL: baseURL)
        reportAddonStatus(
            service: .middlewareAuth,
            title: middlewareAuthAddon.status.title,
            failureReason: middlewareAuthAddon.status.failureReason
                ?? (middlewareAuthAddon.healthAvailable && !middlewareAuthAddon.accessVerified
                    ? "serviço online, mas a senha não foi aceita ou não foi informada"
                    : nil),
            integrity: middlewareAuthAddon.integrityStatus
        )
        if middlewareAuthAddon.accessVerified {
            middlewareAuthClientToken = middlewareAuthAddon.clientToken
            middlewareAuthRuntimeTokenLoaded = !middlewareAuthAddon.clientToken.isEmpty
            localServer?.updateMiddlewareToken(middlewareAuthClientToken)
            localServer?.updateMiddlewareBaseURL(baseURL)
        } else {
            middlewareAuthRuntimeTokenLoaded = false
        }
    }

    func rotateMiddlewareAuthPassword(baseURL: String) async throws -> String {
        var configuration = serverConfiguration
        configuration.middlewareAuthAddonMode = middlewareAuthRuntimeMode
        let token = try await middlewareAuthAddon.rotateManagedClientToken(
            configuration: configuration,
            baseURL: baseURL
        )
        middlewareAuthClientToken = token
        middlewareAuthRuntimeTokenLoaded = true
        return token
    }

    func rotateExternalMiddlewareAuthPassword(baseURL: String) async throws -> String {
        let current = middlewareAuthClientToken.pocketTrimmed.pocketIfEmpty(
            serverConfiguration.middlewareAuthClientToken.pocketTrimmed
        )
        let token = try await MiddlewareAuthClient().rotateClientToken(
            middlewareBaseURL: baseURL,
            clientToken: current
        )
        middlewareAuthClientToken = token
        serverConfiguration.middlewareAuthClientToken = token
        middlewareAuthRuntimeTokenLoaded = true
        localServer?.updateMiddlewareToken(token)
        do {
            try externalMiddlewareTokenStore.save(baseURL: baseURL, clientToken: token)
        } catch {
            throw MiddlewareAuthClientError.rotatedTokenNotSaved
        }
        await ensureMiddlewareAuthAddon(baseURL: baseURL)
        guard middlewareAuthAddon.accessVerified else {
            throw MiddlewareAuthClientError.rotatedTokenNotVerified
        }
        var providerRoute = currentPocketKernelProviderRoute()
        providerRoute.middlewareBaseURL = baseURL
        providerRoute.middlewareClientToken = token
        pocketKernelAddon.updateProviderRoute(providerRoute)
        return token
    }

    func ensurePocketKernelAddon(
        baseURL: String,
        providerRoute: PocketKernelProviderRoute? = nil
    ) async {
        var configuration = serverConfiguration
        configuration.pocketKernelAddonMode = pocketKernelRuntimeMode
        configuration.pocketKernelBaseURL = baseURL
        if !middlewareAuthClientToken.isEmpty {
            configuration.middlewareAuthClientToken = middlewareAuthClientToken
        }
        let evidence = PocketWikiMCPEvidenceStatus.make(
            rootPath: currentSourceURL?.path ?? serverConfiguration.resolvedReferenceURL.path
        )
        var route = providerRoute ?? currentPocketKernelProviderRoute()
        if !middlewareAuthAddon.accessVerified {
            route.middlewareClientToken = ""
        }
        await pocketKernelAddon.start(
            configuration: configuration,
            baseURL: baseURL,
            evidence: evidence,
            providerRoute: route
        )
        if pocketKernelAddon.status == .managed,
           let activeBaseURL = pocketKernelAddon.activeBaseURL {
            let effectiveBaseURL = activeBaseURL.absoluteString
            serverConfiguration.pocketKernelBaseURL = effectiveBaseURL
            localServer?.updatePocketKernelBaseURL(effectiveBaseURL)
            if UserDefaults.standard.string(forKey: "PocketWikiMac.localAI.kernelBaseURL") != effectiveBaseURL {
                UserDefaults.standard.set(effectiveBaseURL, forKey: "PocketWikiMac.localAI.kernelBaseURL")
            }
        }
        reportAddonStatus(
            service: .pocketKernel,
            title: pocketKernelAddon.status.title,
            failureReason: pocketKernelAddon.status.failureReason,
            integrity: pocketKernelAddon.integrityStatus
        )
    }

    func dismissAddonAlert(openLogs: Bool = false) {
        if openLogs {
            selectedTab = .server
        }
        addonAlert = pendingAddonAlerts.isEmpty ? nil : pendingAddonAlerts.removeFirst()
    }

    func registerAvailableAddonUpdate(_ release: CanonicalRelease?) {
        availableAddonRelease = release
        guard let release else { return }
        reportAddonUpdate(
            service: .middlewareAuth,
            integrity: middlewareAuthAddon.integrityStatus,
            release: release
        )
        reportAddonUpdate(
            service: .pocketKernel,
            integrity: pocketKernelAddon.integrityStatus,
            release: release
        )
    }

    func configurePocketKernelProvider(
        baseURL: String,
        providerID: String,
        modelID: String,
        reasoningEffort: String,
        middlewareBaseURL: String,
        projectID: String,
        profileID: String
    ) async {
        let route = PocketKernelProviderRoute(
            providerID: providerID,
            middlewareBaseURL: middlewareBaseURL,
            middlewareClientToken: middlewareAuthAddon.accessVerified ? middlewareAuthClientToken : "",
            projectID: projectID,
            profileID: profileID,
            modelID: modelID,
            reasoningEffort: reasoningEffort
        )
        await ensurePocketKernelAddon(baseURL: baseURL, providerRoute: route)
    }

    func bootstrapManagedServices() async {
        let defaults = UserDefaults.standard
        let middlewareBaseURL = defaults.string(forKey: "PocketWikiMac.localAI.middlewareBaseURL")
            .map { $0.pocketTrimmed.pocketIfEmpty(serverConfiguration.middlewareAuthBaseURL) }
            ?? serverConfiguration.middlewareAuthBaseURL
        await ensureMiddlewareAuthAddon(baseURL: middlewareBaseURL)

        let kernelBaseURL = defaults.string(forKey: "PocketWikiMac.localAI.kernelBaseURL")
            .map { $0.pocketTrimmed.pocketIfEmpty(serverConfiguration.pocketKernelBaseURL) }
            ?? serverConfiguration.pocketKernelBaseURL
        await ensurePocketKernelAddon(baseURL: kernelBaseURL)
    }

    private func currentPocketKernelProviderRoute() -> PocketKernelProviderRoute {
        let defaults = UserDefaults.standard
        let providerID = defaults.string(forKey: "PocketWikiMac.localAI.providerMethod")
            .map { $0.pocketTrimmed.pocketIfEmpty("openai") } ?? "openai"
        let normalizedProviderID = providerID.pocketTrimmed.lowercased().pocketIfEmpty("openai")
        let modelKey: String
        let modelFallback: String
        switch normalizedProviderID {
        case "lmstudio":
            modelKey = "PocketWikiMac.localAI.lmStudioModelID"
            modelFallback = "local-model"
        case "openai":
            modelKey = "PocketWikiMac.localAI.openAIModelID"
            modelFallback = "gpt-5.5"
        default:
            modelKey = "PocketWikiMac.localAI.providerModel.\(normalizedProviderID)"
            modelFallback = ""
        }
        return PocketKernelProviderRoute(
            providerID: providerID,
            middlewareBaseURL: defaults.string(forKey: "PocketWikiMac.localAI.middlewareBaseURL")
                .map { $0.pocketTrimmed.pocketIfEmpty(serverConfiguration.middlewareAuthBaseURL) }
                ?? serverConfiguration.middlewareAuthBaseURL,
            middlewareClientToken: middlewareAuthAddon.accessVerified ? middlewareAuthClientToken : "",
            projectID: defaults.string(forKey: "PocketWikiMac.localAI.middlewareProjectID")
                .map { $0.pocketTrimmed.pocketIfEmpty(serverConfiguration.middlewareAuthProjectID) }
                ?? serverConfiguration.middlewareAuthProjectID,
            profileID: defaults.string(forKey: "PocketWikiMac.localAI.middlewareProfileID")
                .map { $0.pocketTrimmed.pocketIfEmpty(serverConfiguration.middlewareAuthProfileID) }
                ?? serverConfiguration.middlewareAuthProfileID,
            modelID: defaults.string(forKey: modelKey)?.pocketTrimmed.pocketIfEmpty(modelFallback) ?? modelFallback,
            reasoningEffort: defaults.string(forKey: "PocketWikiMac.localAI.reasoningEffort")
                .map { $0.pocketTrimmed.pocketIfEmpty("medium") } ?? "medium"
        )
    }

    func shutdownManagedServices() {
        pocketKernelAddon.stop()
        middlewareAuthAddon.stop()
    }

    var selectedPage: WikiPage? {
        index.page(id: selectedPageID)
    }

    var serverIndicatorTitle: String {
        serverStatus.title
    }

    var serverIndicatorDetail: String {
        serverStatus.detail
    }

    var remoteAIProxyBaseURL: String? {
        nil
    }

    var remoteKernelQueryURL: String? {
        guard case .remoteServer(let url) = sourceMode else { return nil }
        return url.appendingPathComponent("api/kernel/query").absoluteString
    }

    var pocketMemoryCaptureRootPath: String {
        switch sourceMode {
        case .localFolder(let url): url.path
        case .localServer: currentSourceURL?.path ?? serverConfiguration.resolvedReferenceURL.path
        case .remoteServer, .none: FileManager.default.currentDirectoryPath
        }
    }

    var localMCPEvidence: PocketWikiMCPEvidenceStatus {
        if let configured = pocketKernelAddon.configuredEvidence {
            return configured
        }
        let rootPath = currentSourceURL?.path ?? serverConfiguration.resolvedReferenceURL.path
        return PocketWikiMCPEvidenceStatus.make(rootPath: rootPath)
    }

    var canEditExcalidrawDocuments: Bool {
        switch sourceMode {
        case .localFolder, .localServer:
            return currentSourceURL != nil
        case .none, .remoteServer:
            return false
        }
    }

    var filteredPages: [WikiPage] {
        let query = searchText.lowercased().pocketTrimmed
        guard !query.isEmpty else { return index.pages }

        return index.pages.filter { page in
            page.title.lowercased().contains(query)
                || page.path.lowercased().contains(query)
                || page.summary.lowercased().contains(query)
                || page.tags.contains(where: { $0.lowercased().contains(query) })
        }
    }

    var searchResults: [WikiSearchResult] {
        let query = searchText.lowercased().pocketTrimmed
        guard !query.isEmpty else {
            return index.pages.prefix(30).map {
                WikiSearchResult(id: $0.id, pageID: $0.id, title: $0.title, path: $0.path, reason: "pagina")
            }
        }

        return index.pages.compactMap { page in
            if page.title.lowercased().contains(query) {
                return WikiSearchResult(id: page.id, pageID: page.id, title: page.title, path: page.path, reason: "titulo")
            }
            if page.path.lowercased().contains(query) {
                return WikiSearchResult(id: page.id, pageID: page.id, title: page.title, path: page.path, reason: "path")
            }
            if page.summary.lowercased().contains(query) {
                return WikiSearchResult(id: page.id, pageID: page.id, title: page.title, path: page.path, reason: "resumo")
            }
            if page.tags.contains(where: { $0.lowercased().contains(query) }) {
                return WikiSearchResult(id: page.id, pageID: page.id, title: page.title, path: page.path, reason: "tag")
            }
            return nil
        }
        .prefix(30)
        .map(\.self)
    }

    func openFolder() async {
        guard let url = folderPicker.pickFolder() else { return }
        await loadSource(url: url, persistBookmark: true)
    }

    func cancelSourceLoad() {
        guard isLoading else { return }
        sourceLoadGeneration += 1
        contentSnapshotGeneration += 1
        isLoading = false
        statusMessage = "Carregamento cancelado."
    }

    func restoreLastSource() async {
        guard index.pages.isEmpty else { return }
        do {
            guard let bookmark = try bookmarkStore.restore() else { return }
            if bookmark.isStale {
                _ = try bookmarkStore.save(url: bookmark.url)
            }
            await loadSource(url: bookmark.url, persistBookmark: false)
        } catch {
            bookmarkStore.clear()
            errorMessage = "Nao consegui restaurar a pasta salva."
        }
    }

    func reloadCurrentSource() async {
        switch sourceMode {
        case .remoteServer:
            await connectRemoteServer()
        default:
            guard let currentSourceURL else { return }
            await loadSource(url: currentSourceURL, persistBookmark: false)
        }
    }

    func selectPage(_ id: String, tab: WikiTab = .reader) {
        guard index.page(id: id) != nil else { return }
        selectedPageID = id
        selectedTab = tab
        showSearchPalette = false
    }

    func selectTag(_ tag: String) {
        searchText = "#\(tag)"
    }

    func rawContent(for page: WikiPage) -> String? {
        currentFiles.first { $0.relativePath == page.path }?.content
    }

    func saveExcalidrawDocument(path: String, content: String) async throws {
        guard canEditExcalidrawDocuments else {
            throw ExcalidrawDocumentPersistenceError.readonlySource
        }
        guard isExcalidrawPath(path) else {
            throw ExcalidrawDocumentPersistenceError.invalidExtension
        }
        guard let currentSourceURL else {
            throw ExcalidrawDocumentPersistenceError.noLocalSource
        }

        let didStartScope = currentSourceURL.startAccessingSecurityScopedResource()
        defer {
            if didStartScope {
                currentSourceURL.stopAccessingSecurityScopedResource()
            }
        }

        let destination = try WikiFilePathResolver.fileURL(root: currentSourceURL, relativePath: path)
        try content.write(to: destination, atomically: true, encoding: .utf8)
        try await reloadLocalSourceAfterWrite(root: currentSourceURL, selectingPath: path, status: "Excalidraw salvo")
    }

    func createExcalidrawDocument(near page: WikiPage?) async throws -> WikiPage? {
        guard canEditExcalidrawDocuments else {
            throw ExcalidrawDocumentPersistenceError.readonlySource
        }
        guard let currentSourceURL else {
            throw ExcalidrawDocumentPersistenceError.noLocalSource
        }

        let folder = page?.folder ?? ""
        let path = try nextExcalidrawPath(root: currentSourceURL, folder: folder)
        let content = Self.blankExcalidrawContent(title: WikiTextParser.baseName(path))

        let didStartScope = currentSourceURL.startAccessingSecurityScopedResource()
        defer {
            if didStartScope {
                currentSourceURL.stopAccessingSecurityScopedResource()
            }
        }

        let destination = try WikiFilePathResolver.fileURL(root: currentSourceURL, relativePath: path)
        try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
        try content.write(to: destination, atomically: true, encoding: .utf8)
        try await reloadLocalSourceAfterWrite(root: currentSourceURL, selectingPath: path, status: "Novo Excalidraw criado")
        return index.page(id: WikiTextParser.pathToSlug(path))
    }

    func exportPlainExcalidraw(content: String, suggestedName: String) async throws {
        let panel = NSSavePanel()
        panel.canCreateDirectories = true
        panel.allowedContentTypes = [UTType(filenameExtension: "excalidraw") ?? .json]
        panel.nameFieldStringValue = suggestedName.hasSuffix(".excalidraw") ? suggestedName : "\(suggestedName).excalidraw"
        panel.title = "Salvar Excalidraw"
        panel.message = "Exporta a cena atual como arquivo .excalidraw JSON."

        guard panel.runModal() == .OK, let url = panel.url else { return }
        try content.write(to: url, atomically: true, encoding: .utf8)
    }

    func startLocalServer() async {
        serverMode = .localMac
        serverStatus = .starting
        appendServerLog(PocketWikiServerLogEntry(level: .info, message: "Iniciando servidor desktop..."))

        localServer?.stop()
        let configuration = serverConfiguration
        let server = PocketWikiHTTPServer(
            configuration: configuration,
            sourceProvider: { [weak self] in
                await self?.servedSourceSnapshot(configuration: configuration) ?? .unavailable()
            },
            log: { [weak self] entry in
                Task { @MainActor in self?.appendServerLog(entry) }
            }
        )
        if middlewareAuthAddon.accessVerified,
           let activeEndpoint = middlewareAuthAddon.activeEndpoint {
            server.updateMiddlewareBaseURL(activeEndpoint.absoluteString)
            server.updateMiddlewareToken(middlewareAuthClientToken)
        }
        localServer = server

        do {
            let routes = try await server.start()
            serverStatus = .running(routes)
            if let urlText = routes.preferredURL, let url = URL(string: urlText) {
                sourceMode = .localServer(url)
            }
            await verifyLocalServer(routes: routes)
        } catch {
            localServer = nil
            serverStatus = .failed(error.localizedDescription)
            appendServerLog(PocketWikiServerLogEntry(level: .error, message: error.localizedDescription))
        }
    }

    /// Returns only the active, already-loaded wiki cache for an authenticated
    /// Composer scope. It never falls back to loading a configured filesystem root.
    func composerWikiSourceSnapshot(
        for identity: ComposerIdentity,
        authorize: (ComposerIdentity) -> Bool
    ) -> ComposerWikiSourceSnapshot? {
        guard !currentFiles.isEmpty else { return nil }
        return try? ComposerWikiSourceSnapshot(
            identity: identity,
            authorize: authorize,
            loadedFiles: currentFiles.map { (path: $0.relativePath, content: $0.content) }
        )
    }

    func stopLocalServer() {
        localServer?.stop()
        localServer = nil
        serverStatus = .stopped
        if case .localServer = sourceMode {
            sourceMode = currentSourceURL.map { .localFolder($0) } ?? .none
        }
        appendServerLog(PocketWikiServerLogEntry(level: .info, message: "Servidor desktop desligado."))
    }

    func toggleLocalServer() async {
        if case .running = serverStatus {
            stopLocalServer()
        } else {
            await startLocalServer()
        }
    }

    func connectRemoteServer() async {
        sourceLoadGeneration += 1
        contentSnapshotGeneration += 1
        let generation = sourceLoadGeneration
        isLoading = false
        serverMode = .external
        errorMessage = nil
        remoteConnectionMessage = "Conectando..."
        appendServerLog(PocketWikiServerLogEntry(level: .info, message: "Conectando em \(remoteServerURLText.pocketTrimmed)..."))

        do {
            let result = try await remoteClient.connect(to: remoteServerURLText)
            guard generation == sourceLoadGeneration else { return }
            UserDefaults.standard.set(result.baseURL.absoluteString, forKey: "PocketWikiMac.remoteServerURL")
            remoteServerURLText = result.baseURL.absoluteString
            remoteMCPEvidence = result.config.mcpEvidence
            applyLoadedFiles(
                files: result.source.files,
                sourceName: result.source.rootName,
                loadIssues: [],
                selectedMode: .remoteServer(result.baseURL),
                status: "\(result.source.files.count) paginas remotas carregadas"
            )
            serverStatus = .remoteConnected(result.baseURL)
            remoteConnectionMessage = "Conectado em \(result.baseURL.absoluteString)"
            appendServerLog(PocketWikiServerLogEntry(level: .info, message: remoteConnectionMessage))
        } catch {
            guard generation == sourceLoadGeneration else { return }
            remoteMCPEvidence = nil
            serverStatus = .failed(error.localizedDescription)
            remoteConnectionMessage = error.localizedDescription
            errorMessage = error.localizedDescription
            appendServerLog(PocketWikiServerLogEntry(level: .error, message: "Conexao remota falhou: \(error.localizedDescription)"))
        }
    }

    func disconnectRemoteServer() {
        guard case .remoteServer = sourceMode else { return }
        sourceMode = .none
        index = .empty
        currentFiles = []
        currentSourceURL = nil
        remoteMCPEvidence = nil
        selectedPageID = nil
        selectedTab = .server
        serverStatus = localServer == nil ? .stopped : serverStatus
        remoteConnectionMessage = "Servidor remoto desconectado."
        appendServerLog(PocketWikiServerLogEntry(level: .info, message: remoteConnectionMessage))
    }

    private func loadSource(url: URL, persistBookmark: Bool) async {
        sourceLoadGeneration += 1
        contentSnapshotGeneration += 1
        let generation = sourceLoadGeneration
        let snapshotGeneration = contentSnapshotGeneration
        isLoading = true
        errorMessage = nil
        statusMessage = "Carregando \(url.lastPathComponent)..."
        defer {
            if generation == sourceLoadGeneration {
                isLoading = false
            }
        }

        let didStartScope = url.startAccessingSecurityScopedResource()
        defer {
            if didStartScope {
                url.stopAccessingSecurityScopedResource()
            }
        }

        do {
            if persistBookmark {
                _ = try bookmarkStore.save(url: url)
            }

            let loaded = try await WikiFolderLoader.loadFilesAsync(from: url)
            guard generation == sourceLoadGeneration,
                  snapshotGeneration == contentSnapshotGeneration else { return }
            let pendingCloudFiles = loaded.issues.filter {
                $0.hasPrefix("arquivo do iCloud aguardando download:")
            }.count
            applyLoadedFiles(
                files: loaded.files,
                sourceName: url.lastPathComponent,
                loadIssues: loaded.issues,
                selectedMode: .localFolder(url),
                status: pendingCloudFiles == 0
                    ? "\(loaded.files.count) paginas carregadas"
                    : "\(loaded.files.count) paginas carregadas; \(pendingCloudFiles) arquivo(s) do iCloud pendentes"
            )
            if loaded.files.isEmpty && pendingCloudFiles > 0 {
                errorMessage = "Arquivos do iCloud ainda nao foram baixados. Aguarde e recarregue a pasta."
            }
            currentSourceURL = url
            if pocketKernelAddon.managedProcessID != nil {
                pocketKernelAddon.stop()
                let kernelBaseURL = UserDefaults.standard.string(forKey: "PocketWikiMac.localAI.kernelBaseURL")
                    .map { $0.pocketTrimmed.pocketIfEmpty(serverConfiguration.pocketKernelBaseURL) }
                    ?? serverConfiguration.pocketKernelBaseURL
                await ensurePocketKernelAddon(baseURL: kernelBaseURL)
            }
        } catch {
            if generation == sourceLoadGeneration {
                errorMessage = "Falha ao carregar \(url.lastPathComponent): \(error.localizedDescription)"
            }
        }
    }

    private func applyLoadedFiles(files: [WikiFile], sourceName: String, loadIssues: [String], selectedMode: WikiSourceMode, status: String) {
        let nextIndex = indexer.buildIndex(files: files, sourceName: sourceName, loadIssues: loadIssues)
        currentFiles = files
        index = nextIndex
        sourceMode = selectedMode
        selectedPageID = nextIndex.homePage?.id
        selectedTab = selectedMode == .none ? .server : .dashboard
        statusMessage = status
    }

    private func reloadLocalSourceAfterWrite(root: URL, selectingPath: String, status: String) async throws {
        contentSnapshotGeneration += 1
        let sourceGeneration = sourceLoadGeneration
        let snapshotGeneration = contentSnapshotGeneration
        let loaded = try await WikiFolderLoader.loadFilesAsync(from: root)
        guard sourceGeneration == sourceLoadGeneration,
              snapshotGeneration == contentSnapshotGeneration else { return }
        let selectedID = WikiTextParser.pathToSlug(selectingPath)
        let previousTab = selectedTab
        let previousMode = sourceMode
        let nextIndex = indexer.buildIndex(files: loaded.files, sourceName: root.lastPathComponent, loadIssues: loaded.issues)

        currentFiles = loaded.files
        index = nextIndex
        if case .localServer(let url) = previousMode {
            sourceMode = .localServer(url)
        } else {
            sourceMode = .localFolder(root)
        }
        selectedPageID = nextIndex.page(id: selectedID)?.id ?? nextIndex.homePage?.id
        selectedTab = selectedPageID == nil ? .dashboard : previousTab
        statusMessage = status
    }

    private func nextExcalidrawPath(root: URL, folder: String) throws -> String {
        for number in 1...999 {
            let suffix = number == 1 ? "" : " \(number)"
            let name = "Novo Desenho\(suffix).excalidraw"
            let path = folder.isEmpty ? name : "\(folder)/\(name)"
            let url = try WikiFilePathResolver.fileURL(root: root, relativePath: path)
            if !FileManager.default.fileExists(atPath: url.path) {
                return path
            }
        }
        throw ExcalidrawDocumentPersistenceError.fileExists
    }

    private func isExcalidrawPath(_ path: String) -> Bool {
        let lower = path.lowercased()
        return lower.hasSuffix(".excalidraw") || lower.hasSuffix(".excalidraw.md")
    }

    private static func blankExcalidrawContent(title: String) -> String {
        """
        {
          "type": "excalidraw",
          "version": 2,
          "source": "https://github.com/irinery/PocketWiki",
          "elements": [],
          "appState": {
            "name": "\(title)",
            "theme": "dark",
            "viewBackgroundColor": "#ffffff"
          },
          "files": {}
        }

        """
    }

    private func servedSourceSnapshot(configuration: PocketWikiServerConfiguration) async -> PocketWikiServedSource {
        if !currentFiles.isEmpty {
            return PocketWikiServedSource(
                rootName: index.sourceName,
                rootPath: currentSourceURL?.path,
                source: sourceMode.title,
                configured: true,
                readonly: true,
                available: true,
                status: "ready",
                files: currentFiles
            )
        }

        let referenceURL = configuration.resolvedReferenceURL
        do {
            let loaded = try await WikiFolderLoader.loadFilesAsync(from: referenceURL)
            return PocketWikiServedSource(
                rootName: referenceURL.lastPathComponent,
                rootPath: referenceURL.path,
                source: "env",
                configured: true,
                readonly: configuration.referenceReadonly,
                available: true,
                status: "ready",
                files: loaded.files
            )
        } catch {
            return .unavailable(rootName: referenceURL.lastPathComponent, status: "missing")
        }
    }

    private func appendServerLog(_ entry: PocketWikiServerLogEntry) {
        serverLogs.append(entry)
        if serverLogs.count > 240 {
            serverLogs.removeFirst(serverLogs.count - 240)
        }
    }

    private func reportAddonStatus(
        service: PocketAddonService,
        title: String,
        failureReason: String?,
        integrity: PocketAddonIntegrityStatus
    ) {
        let message = failureReason.map { "\(service.title): \($0)" }
            ?? "\(service.title): \(title). \(integrity.title)."
        guard lastAddonStatusSignature[service] != message else { return }
        lastAddonStatusSignature[service] = message
        if failureReason != nil {
            handleAddonEvent(
                PocketAddonRuntimeEvent(
                    service: service,
                    level: .error,
                    message: message,
                    presentsAlert: true
                )
            )
        } else {
            appendServerLog(PocketWikiServerLogEntry(level: .info, message: message))
        }
        if let availableAddonRelease {
            reportAddonUpdate(service: service, integrity: integrity, release: availableAddonRelease)
        }
    }

    private func reportAddonUpdate(
        service: PocketAddonService,
        integrity: PocketAddonIntegrityStatus,
        release: CanonicalRelease
    ) {
        let message: String
        let level: PocketWikiServerLogEntry.Level
        if let remote = release.addonBuilds?.build(for: service) {
            if case .verified(let local) = integrity {
                message = local.ref == remote.ref
                    ? "Release \(release.tag): \(service.title) permanece em \(remote.shortRef)."
                    : "Release \(release.tag): \(service.title) será atualizado de \(local.shortRef) para \(remote.shortRef)."
            } else {
                message = "Release \(release.tag): \(service.title) empacotado em \(remote.shortRef); a instalação validará o SHA-256."
            }
            level = .info
        } else {
            message = "Release \(release.tag): manifesto remoto do \(service.title) ausente; o ZIP será validado internamente antes da instalação."
            level = .warning
        }
        guard lastAddonUpdateSignature[service] != message else { return }
        lastAddonUpdateSignature[service] = message
        appendServerLog(PocketWikiServerLogEntry(level: level, message: message))
    }

    private func handleAddonEvent(_ event: PocketAddonRuntimeEvent) {
        let message = event.message.hasPrefix(event.service.title)
            ? event.message
            : "\(event.service.title): \(event.message)"
        appendServerLog(PocketWikiServerLogEntry(level: event.level, message: message))
        guard event.presentsAlert else { return }
        let alert = PocketAddonAlert(service: event.service, message: message)
        if addonAlert == nil {
            addonAlert = alert
        } else if addonAlert?.message != alert.message,
                  !pendingAddonAlerts.contains(where: { $0.message == alert.message }) {
            pendingAddonAlerts.append(alert)
        }
    }

    private func verifyLocalServer(routes: PocketWikiRouteSnapshot) async {
        let localURLText = routes.local.first { $0.contains("127.0.0.1") } ?? routes.local.first
        guard let localURLText,
              let configURL = URL(string: localURLText)?.appendingPathComponent("api/config"),
              let webURL = URL(string: localURLText) else {
            return
        }

        do {
            var configRequest = URLRequest(url: configURL)
            configRequest.timeoutInterval = 3
            var webRequest = URLRequest(url: webURL)
            webRequest.timeoutInterval = 3

            let (_, configResponse) = try await URLSession.shared.data(for: configRequest)
            let configStatus = (configResponse as? HTTPURLResponse)?.statusCode ?? 0
            let (_, webResponse) = try await URLSession.shared.data(for: webRequest)
            let webStatus = (webResponse as? HTTPURLResponse)?.statusCode ?? 0

            if 200..<300 ~= configStatus, 200..<300 ~= webStatus {
                appendServerLog(PocketWikiServerLogEntry(level: .info, message: "Self-check OK em \(localURLText)."))
            } else {
                let message = "Self-check retornou web \(webStatus), api/config \(configStatus)."
                serverStatus = .failed(message)
                localServer?.stop()
                localServer = nil
                sourceMode = currentSourceURL.map { .localFolder($0) } ?? .none
                appendServerLog(PocketWikiServerLogEntry(level: .error, message: message))
            }
        } catch {
            let message = "Self-check local falhou: \(error.localizedDescription)"
            serverStatus = .failed(message)
            localServer?.stop()
            localServer = nil
            sourceMode = currentSourceURL.map { .localFolder($0) } ?? .none
            appendServerLog(PocketWikiServerLogEntry(level: .error, message: message))
        }
    }
}
