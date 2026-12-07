// 脚手架+ macOS launcher (v1.3.7).
// AppKit owns the window, instance configuration, process launch, heap probe and
// the existing /fang/api/dsh-mode bridge. WKWebView only renders the design01
// shell; every action crosses one JSON message handler.
import AppKit
import WebKit
import Foundation
import Darwin

private let productName = "脚手架+"
private let launcherVersion = "1.3.7"
private let exeName = "DeepSeek Harness"
private let defaultHeapGB = 8
private let defaultArchiveGB = 64
private let heapMinGB = 1
private let heapMaxGB = 512
private let archiveMinGB = 16
private let archiveMaxGB = 512
private let modeValues = ["hibernate", "standard", "performance"]

private struct Instance {
  var name: String
  var heapGB: Int = defaultHeapGB
  var archiveGB: Int = defaultArchiveGB
  var executablePath: String = ""
  var mode: String = "standard"
}

private struct BridgeInfo {
  let origin: String
  let token: String
  let instanceId: String
  let pid: Int32
}

private final class DragView: NSView {
  override func mouseDown(with event: NSEvent) {
    window?.performDrag(with: event)
  }
}

private func expandedPath(_ value: String) -> String {
  (value as NSString).expandingTildeInPath
}

private func normalizedMode(_ value: String?) -> String {
  let mode = (value ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  return modeValues.contains(mode) ? mode : "standard"
}

private func modeLabel(_ mode: String) -> String {
  switch normalizedMode(mode) {
  case "hibernate": return "休眠"
  case "performance": return "性能"
  default: return "标准"
  }
}

private func modeDetail(_ mode: String) -> String {
  switch normalizedMode(mode) {
  case "hibernate": return "仅守护"
  case "performance": return "DSH 优先调度"
  default: return "不干预调度"
  }
}

private func jsonObject(_ data: Data?) -> [String: Any]? {
  guard let data, !data.isEmpty else { return nil }
  return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}

private func jsonString(_ object: [String: Any]?, _ key: String) -> String {
  guard let value = object?[key] else { return "" }
  if let text = value as? String { return text }
  if let number = value as? NSNumber { return number.stringValue }
  return ""
}

private func jsonInt(_ object: [String: Any]?, _ key: String) -> Int {
  guard let value = object?[key] else { return 0 }
  if let number = value as? NSNumber { return number.intValue }
  if let text = value as? String { return Int(text) ?? 0 }
  return 0
}

private func processAlive(_ pid: Int32) -> Bool {
  guard pid > 1 else { return false }
  if kill(pid, 0) == 0 { return true }
  return errno == EPERM
}

private func processPath(_ pid: Int32) -> String {
  var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
  let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
  return length > 0 ? String(cString: buffer) : ""
}

private func processParent(_ pid: Int32) -> Int32 {
  var bsd = proc_bsdinfo()
  let size = Int32(MemoryLayout<proc_bsdinfo>.size)
  guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, size) == size else { return 0 }
  return Int32(bsd.pbi_ppid)
}

private func allProcessIDs() -> [Int32] {
  let count = proc_listallpids(nil, 0)
  guard count > 0 else { return [] }
  var pids = [pid_t](repeating: 0, count: Int(count) + 64)
  let actual = pids.withUnsafeMutableBytes { raw -> Int32 in
    proc_listallpids(raw.baseAddress, Int32(raw.count))
  }
  guard actual > 0 else { return [] }
  return (0..<Int(actual)).map { Int32(pids[$0]) }.filter { $0 > 1 }
}

private func availablePhysicalGB() -> Double {
  var stats = vm_statistics64()
  var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64_data_t>.size / MemoryLayout<integer_t>.size)
  let host = mach_host_self()
  let result = withUnsafeMutablePointer(to: &stats) { pointer in
    pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
      host_statistics64(host, HOST_VM_INFO64, $0, &count)
    }
  }
  guard result == KERN_SUCCESS else { return 0 }
  let pages = Double(stats.free_count) + Double(stats.inactive_count)
  return pages * Double(vm_kernel_page_size) / 1_073_741_824.0
}

private final class LauncherController: NSObject, WKScriptMessageHandler, NSWindowDelegate, WKNavigationDelegate {
  private var window: NSWindow!
  private var webView: WKWebView!
  private var configRoot: URL!
  private var dataRoot: URL!
  private var instances: [Instance] = []
  private var selectedName = ""
  private var busy = false
  private var syncing = false
  private var statusText = "就绪。"
  private var modeText = "未检测到运行中的客户端；点击上方模式按钮将启动客户端并应用。"
  private var measuredHeapMaxGB = 0
  private var statusTimer: Timer?
  private var snapshotPath: String? {
    let args = CommandLine.arguments
    guard let index = args.firstIndex(of: "--snapshot"), index + 1 < args.count else { return nil }
    return args[index + 1]
  }

  override init() {
    super.init()
    let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
    configRoot = appSupport.appendingPathComponent("\(productName)/launcher", isDirectory: true)
    dataRoot = appSupport.appendingPathComponent("@Weng-ai/dsh-desktop", isDirectory: true)
    try? FileManager.default.createDirectory(at: configRoot, withIntermediateDirectories: true)
    try? FileManager.default.createDirectory(at: dataRoot, withIntermediateDirectories: true)
    loadInstances()
  }

  func start() {
    let configuration = WKWebViewConfiguration()
    let userContent = WKUserContentController()
    userContent.add(self, name: "launcher")
    configuration.userContentController = userContent
    configuration.preferences.setValue(true, forKey: "developerExtrasEnabled")

    webView = WKWebView(frame: .zero, configuration: configuration)
    webView.navigationDelegate = self
    if #available(macOS 13.3, *) { webView.isInspectable = true }

    let container = NSView(frame: .zero)
    container.wantsLayer = true
    container.layer?.backgroundColor = NSColor(calibratedRed: 0.043, green: 0.051, blue: 0.063, alpha: 1).cgColor
    webView.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(webView)
    NSLayoutConstraint.activate([
      webView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
      webView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
      webView.topAnchor.constraint(equalTo: container.topAnchor),
      webView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
    ])

    let drag = DragView(frame: .zero)
    drag.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(drag)
    NSLayoutConstraint.activate([
      drag.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 78),
      drag.trailingAnchor.constraint(equalTo: container.trailingAnchor),
      drag.topAnchor.constraint(equalTo: container.topAnchor),
      drag.heightAnchor.constraint(equalToConstant: 44),
    ])

    window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
      styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    window.title = "性能模式—启动器"
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.isMovableByWindowBackground = false
    window.backgroundColor = NSColor(calibratedRed: 0.043, green: 0.051, blue: 0.063, alpha: 1)
    window.contentMinSize = NSSize(width: 800, height: 600)
    window.contentMaxSize = NSSize(width: 800, height: 600)
    window.standardWindowButton(.zoomButton)?.isEnabled = false
    window.contentView = container
    window.delegate = self
    window.center()
    window.makeKeyAndOrderFront(nil)

    buildMenu()
    loadHTML()
    NSApp.activate(ignoringOtherApps: true)
    statusTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
      self?.refreshModeStatus()
    }
    if let timer = statusTimer { RunLoop.main.add(timer, forMode: .common) }
  }

  private func buildMenu() {
    let mainMenu = NSMenu()
    let appItem = NSMenuItem()
    mainMenu.addItem(appItem)
    let appMenu = NSMenu()
    appMenu.addItem(withTitle: "关于 \(productName) 启动器", action: nil, keyEquivalent: "")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "隐藏 \(productName) 启动器", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "退出 \(productName) 启动器", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appItem.submenu = appMenu
    let editItem = NSMenuItem()
    mainMenu.addItem(editItem)
    let editMenu = NSMenu(title: "编辑")
    editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
    editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
    editMenu.addItem(.separator())
    editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editItem.submenu = editMenu
    NSApp.mainMenu = mainMenu
  }

  private func loadHTML() {
    if let url = Bundle.main.url(forResource: "Launcher", withExtension: "html") {
      webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
    } else {
      webView.loadHTMLString("<html><body style='background:#15171c;color:#fff;font:14px -apple-system'>Launcher.html 未打包。</body></html>", baseURL: nil)
    }
  }

  // MARK: - Instance configuration

  private var configFile: URL { configRoot.appendingPathComponent("instances.tsv") }

  private func loadInstances() {
    var loaded: [Instance] = []
    if let text = try? String(contentsOf: configFile, encoding: .utf8) {
      for rawLine in text.components(separatedBy: .newlines) {
        let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if line.isEmpty || line.hasPrefix("#") { continue }
        let fields = rawLine.components(separatedBy: "\t")
        guard fields.count >= 4 else { continue }
        let name = fields[0].trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { continue }
        let heap = max(heapMinGB, min(heapMaxGB, Int(fields[1]) ?? defaultHeapGB))
        let archive = max(archiveMinGB, min(archiveMaxGB, Int(fields[2]) ?? defaultArchiveGB))
        let path = fields[3].trimmingCharacters(in: .whitespacesAndNewlines)
        let mode = fields.count > 4 ? normalizedMode(fields[4]) : "standard"
        loaded.append(Instance(name: name, heapGB: heap, archiveGB: archive, executablePath: path, mode: mode))
      }
    }
    if loaded.isEmpty {
      loaded = [Instance(name: "main", executablePath: defaultExecutablePath())]
    }
    instances = loaded
    selectedName = instances.first?.name ?? "main"
  }

  private func saveInstances() {
    var text = "# \(productName) Launcher instances: name<TAB>heapGB<TAB>archiveGB<TAB>executable<TAB>mode\n"
    for item in instances {
      text += "\(item.name)\t\(item.heapGB)\t\(item.archiveGB)\t\(item.executablePath)\t\(normalizedMode(item.mode))\n"
    }
    let temp = configRoot.appendingPathComponent("instances.tsv.tmp-\(getpid())")
    do {
      try text.write(to: temp, atomically: false, encoding: .utf8)
      _ = try FileManager.default.replaceItemAt(configFile, withItemAt: temp)
    } catch {
      try? text.write(to: configFile, atomically: true, encoding: .utf8)
      try? FileManager.default.removeItem(at: temp)
    }
  }

  private var selectedInstance: Instance? {
    instances.first { $0.name == selectedName }
  }

  private var selectedIndex: Int? {
    instances.firstIndex { $0.name == selectedName }
  }

  // MARK: - Paths and bridge

  private func defaultExecutablePath() -> String {
    let hostApp = Bundle.main.bundleURL
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    let candidates = [
      hostApp.appendingPathComponent("Contents/MacOS/\(exeName)").path,
      "/Applications/\(productName).app/Contents/MacOS/\(exeName)",
      "/Applications/DeepSeek Harness.app/Contents/MacOS/\(exeName)",
      NSHomeDirectory() + "/Applications/\(productName).app/Contents/MacOS/\(exeName)",
    ]
    return candidates.first { FileManager.default.isExecutableFile(atPath: $0) } ?? candidates[0]
  }

  private func executableURL(for item: Instance) -> URL? {
    var path = expandedPath(item.executablePath)
    if path.isEmpty { path = defaultExecutablePath() }
    if path.hasSuffix(".app") { path += "/Contents/MacOS/\(exeName)" }
    guard FileManager.default.isExecutableFile(atPath: path) else { return nil }
    return URL(fileURLWithPath: path)
  }

  private func bridgePaths(for name: String) -> [URL] {
    [
      dataRoot.appendingPathComponent("instances/\(name)/launcher-bridge.json"),
      dataRoot.appendingPathComponent("launcher-bridge.json"),
    ]
  }

  private func readBridge(_ name: String) -> BridgeInfo? {
    for path in bridgePaths(for: name) {
      guard let data = try? Data(contentsOf: path), let object = jsonObject(data) else { continue }
      let origin = jsonString(object, "origin").trimmingCharacters(in: .whitespacesAndNewlines)
      guard !origin.isEmpty else { continue }
      let instanceId = jsonString(object, "instanceId")
      if !instanceId.isEmpty && instanceId.caseInsensitiveCompare(name) != .orderedSame { continue }
      let pid = Int32(jsonInt(object, "pid"))
      if pid > 1 && !processAlive(pid) { continue }
      return BridgeInfo(origin: origin, token: jsonString(object, "token"), instanceId: instanceId, pid: pid)
    }
    return nil
  }

  private func waitForBridge(_ name: String, timeout: TimeInterval) -> BridgeInfo? {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if let bridge = readBridge(name) { return bridge }
      Thread.sleep(forTimeInterval: 0.5)
    }
    return nil
  }

  private func runningPIDs(executable: String) -> [Int32] {
    let target = URL(fileURLWithPath: expandedPath(executable)).standardized.path
    return allProcessIDs().filter { processPath($0) == target }
  }

  private func terminateTree(_ root: Int32) -> Bool {
    guard root > 1 else { return false }
    var parentMap: [Int32: Int32] = [:]
    for pid in allProcessIDs() { parentMap[pid] = processParent(pid) }
    var descendants: [Int32] = []
    var frontier: [Int32] = [root]
    while !frontier.isEmpty {
      let parent = frontier.removeFirst()
      let children = parentMap.filter { $0.value == parent }.map { $0.key }
      descendants.append(contentsOf: children)
      frontier.append(contentsOf: children)
    }
    let pids = descendants.reversed() + [root]
    for pid in pids { _ = kill(pid, SIGTERM) }
    let deadline = Date().addingTimeInterval(5)
    while Date() < deadline {
      if !processAlive(root) && pids.allSatisfy({ !processAlive($0) }) { return true }
      Thread.sleep(forTimeInterval: 0.2)
    }
    for pid in pids where processAlive(pid) { _ = kill(pid, SIGKILL) }
    Thread.sleep(forTimeInterval: 0.3)
    return !processAlive(root)
  }

  private func startInstance(_ item: Instance) throws -> Int32 {
    guard let executable = executableURL(for: item) else {
      throw NSError(domain: "launcher", code: 1, userInfo: [NSLocalizedDescriptionKey: "找不到 \(exeName) 可执行文件。"])
    }
    let home = dataRoot.appendingPathComponent("instances/\(item.name)/dsh-home", isDirectory: true)
    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    var environment = ProcessInfo.processInfo.environment
    environment["JIAOSHOUJIA_INSTANCE_ID"] = item.name
    environment["JIAOSHOUJIA_HEAP_GB"] = String(item.heapGB)
    environment["JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB"] = String(measuredHeapMaxGB > 0 ? measuredHeapMaxGB : item.heapGB)
    environment["JIAOSHOUJIA_MODE"] = normalizedMode(item.mode)
    environment["JIAOSHOUJIA_AVAILABLE_PHYSICAL_GB"] = String(format: "%.2f", availablePhysicalGB())
    environment["JIAOSHOUJIA_ARCHIVE_GB"] = String(item.archiveGB)
    environment["DSH_HOME"] = home.path

    let process = Process()
    process.executableURL = executable
    process.arguments = ["--js-flags=--max-old-space-size=\(item.heapGB * 1024)"]
    process.environment = environment
    try process.run()
    return process.processIdentifier
  }

  private func requestJSON(method: String, url: URL, token: String, body: [String: Any]?) -> (Int, [String: Any]?) {
    var request = URLRequest(url: url)
    request.httpMethod = method
    request.timeoutInterval = 20
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if !token.isEmpty { request.setValue(token, forHTTPHeaderField: "x-fang-auth") }
    if let body { request.httpBody = try? JSONSerialization.data(withJSONObject: body) }
    let semaphore = DispatchSemaphore(value: 0)
    var status = 0
    var object: [String: Any]?
    URLSession.shared.dataTask(with: request) { data, response, _ in
      status = (response as? HTTPURLResponse)?.statusCode ?? 0
      object = jsonObject(data)
      semaphore.signal()
    }.resume()
    _ = semaphore.wait(timeout: .now() + 25)
    return (status, object)
  }

  private func postMode(_ bridge: BridgeInfo, _ target: String) -> (Bool, String) {
    guard let url = URL(string: bridge.origin + "/fang/api/dsh-mode") else { return (false, "桥接地址无效。") }
    let (status, object) = requestJSON(method: "POST", url: url, token: bridge.token, body: ["mode": normalizedMode(target)])
    if status >= 200 && status < 300 && (object?["error"] == nil || jsonString(object, "error").isEmpty) { return (true, "") }
    let error = jsonString(object, "error")
    return (false, error.isEmpty ? "HTTP \(status)" : error)
  }

  private func switchMode(_ target: String) {
    guard !busy, let index = selectedIndex else { return }
    let item = instances[index]
    busy = true
    statusText = "正在切换到「\(modeLabel(target))」…"
    modeText = "正在切换，请稍候…"
    pushState()
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      guard let self else { return }
      var error: String?
      var bridge = self.readBridge(item.name)
      if bridge == nil {
        let running = self.runningPIDs(executable: item.executablePath.isEmpty ? self.defaultExecutablePath() : item.executablePath)
        if let pid = running.first {
          _ = self.terminateTree(pid)
          Thread.sleep(forTimeInterval: 0.8)
        }
        do {
          _ = try self.startInstance(item)
          bridge = self.waitForBridge(item.name, timeout: 45)
        } catch let failure {
          error = failure.localizedDescription
        }
      }
      if let bridge {
        let first = self.postMode(bridge, target)
        if !first.0 {
          error = first.1
        }
        // The mode API applies the target to the live host. Restarting here
        // used to kill the host and leave the Electron shell behind, so the
        // successful path only updates the local instance state.

      } else if error == nil {
        error = "主程序启动后未在 45 秒内就绪。"
      }
      DispatchQueue.main.async {
        self.busy = false
        if let error {
          self.statusText = "切换失败：\(error)"
          self.modeText = "切换失败：\(error)"
        } else {
          if let idx = self.instances.firstIndex(where: { $0.name == item.name }) {
            self.instances[idx].mode = normalizedMode(target)
            self.saveInstances()
          }
          self.statusText = "已切换到「\(modeLabel(target))」；右下角按钮会按真实状态更新。"
          self.modeText = "当前：\(modeLabel(target))；点击上方按钮切换"
        }
        self.pushState()
        self.refreshModeStatus()
      }
    }
  }

  private func refreshModeStatus() {
    guard !busy, !syncing, let item = selectedInstance else { return }
    guard let bridge = readBridge(item.name) else {
      modeText = "未检测到运行中的客户端；点击上方模式按钮将启动客户端并应用。"
      pushState()
      return
    }
    syncing = true
    DispatchQueue.global(qos: .utility).async { [weak self] in
      guard let self else { return }
      guard let url = URL(string: bridge.origin + "/fang/api/dsh-mode") else {
        DispatchQueue.main.async { self.syncing = false }
        return
      }
      let (status, object) = self.requestJSON(method: "GET", url: url, token: bridge.token, body: nil)
      DispatchQueue.main.async {
        self.syncing = false
        let error = jsonString(object, "error")
        if status < 200 || status >= 300 || !error.isEmpty {
          self.modeText = "读取模式失败：\(error.isEmpty ? "HTTP \(status)" : error)"
        } else if object?["supported"] as? Bool != true {
          self.modeText = "当前客户端不支持三态模式（需 macOS 母体且 helper 可用）。"
        } else {
          let mode = normalizedMode(jsonString(object, "mode"))
          self.modeText = "当前：\(modeLabel(mode))；点击上方按钮切换"
          if let idx = self.instances.firstIndex(where: { $0.name == item.name }), self.instances[idx].mode != mode {
            self.instances[idx].mode = mode
            self.saveInstances()
          }
        }
        self.pushState()
      }
    }
  }

  // MARK: - UI actions

  private func selectInstance(_ name: String) {
    guard instances.contains(where: { $0.name == name }) else { return }
    selectedName = name
    pushState()
    refreshModeStatus()
  }

  private func createInstance() {
    var index = 2
    while instances.contains(where: { $0.name == "instance\(index)" }) { index += 1 }
    let name = "instance\(index)"
    let heap = measuredHeapMaxGB > 0 ? min(defaultHeapGB, measuredHeapMaxGB) : defaultHeapGB
    instances.append(Instance(name: name, heapGB: max(heapMinGB, heap), archiveGB: defaultArchiveGB,
                              executablePath: defaultExecutablePath(), mode: "standard"))
    selectedName = name
    saveInstances()
    statusText = "已新建实例 \(name)；修改名称/路径后点「新建 / 保存实例」保存。"
    pushState()
  }

  private func saveFromEditor(_ body: [String: Any]) {
    let name = (body["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let valid = name.range(of: "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$", options: .regularExpression) != nil
    guard valid else {
      statusText = "实例名只能使用字母、数字、- 和 _，且以字母或数字开头（最多 32 字符）。"
      pushState()
      return
    }
    guard let index = selectedIndex else { return }
    if name != instances[index].name && instances.contains(where: { $0.name.caseInsensitiveCompare(name) == .orderedSame }) {
      statusText = "实例名 \(name) 已存在。"
      pushState()
      return
    }
    let heap = max(heapMinGB, min(heapMaxGB, jsonInt(body, "heapGB")))
    let archive = max(archiveMinGB, min(archiveMaxGB, jsonInt(body, "archiveGB")))
    let path = (body["executablePath"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    instances[index].name = name
    instances[index].heapGB = heap
    instances[index].archiveGB = archive
    instances[index].executablePath = path
    selectedName = name
    saveInstances()
    statusText = "已保存实例 \(name)：V8 堆 \(heap) GiB，档案目标 \(archive) GiB。"
    pushState()
  }

  private func removeSelected() {
    guard let index = selectedIndex else { return }
    let name = instances[index].name
    let alert = NSAlert()
    alert.messageText = "删除实例配置 \(name)？"
    alert.informativeText = "不会删除已有 DSH_HOME 数据。"
    alert.addButton(withTitle: "删除")
    alert.addButton(withTitle: "取消")
    alert.alertStyle = .warning
    guard alert.runModal() == .alertFirstButtonReturn else { return }
    instances.remove(at: index)
    selectedName = instances.first?.name ?? ""
    saveInstances()
    statusText = "已删除实例配置 \(name)（数据目录保留）。"
    pushState()
  }

  private func launchSelected() {
    guard let item = selectedInstance else { return }
    do {
      let pid = try startInstance(item)
      statusText = "已启动实例 \(item.name)（PID \(pid)）。"
    } catch {
      statusText = "启动失败：\(error.localizedDescription)"
    }
    pushState()
  }

  private func browseExecutable() {
    guard let index = selectedIndex else { return }
    let panel = NSOpenPanel()
    panel.title = "选择 \(exeName) 可执行文件"
    panel.canChooseFiles = true
    panel.canChooseDirectories = true
    panel.allowsMultipleSelection = false
    panel.prompt = "选择"
    guard panel.runModal() == .OK, let url = panel.url else { return }
    var path = url.path
    if path.hasSuffix(".app") { path += "/Contents/MacOS/\(exeName)" }
    instances[index].executablePath = path
    statusText = "已选择 \(path)；点「新建 / 保存实例」写入配置。"
    pushState()
  }

  private func hostProbeExecutable() -> String? {
    guard let item = selectedInstance, let executable = executableURL(for: item) else { return nil }
    let hostApp = executable.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let node = hostApp.appendingPathComponent("Resources/runtime/primary-runtime/dependencies/node/bin/node").path
    return FileManager.default.isExecutableFile(atPath: node) ? node : executable.path
  }

  private func probeHeap() {
    guard let probe = hostProbeExecutable() else {
      statusText = "请先选择 \(exeName) 可执行文件，才能探测真实堆上限。"
      pushState()
      return
    }
    statusText = "正在探测 heap_size_limit…"
    pushState()
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      guard let self else { return }
      let process = Process()
      process.executableURL = URL(fileURLWithPath: probe)
      process.arguments = ["--max-old-space-size=\(heapMaxGB * 1024)", "-e",
                           "const v8=require('node:v8');const s=v8.getHeapStatistics();process.stdout.write(JSON.stringify({limit:s.heap_size_limit,runtime:process.versions.electron||process.version}));"]
      var environment = ProcessInfo.processInfo.environment
      environment["ELECTRON_RUN_AS_NODE"] = "1"
      process.environment = environment
      let pipe = Pipe()
      process.standardOutput = pipe
      process.standardError = Pipe()
      var limitGB = 0.0
      var failure: String?
      do {
        try process.run()
        let deadline = Date().addingTimeInterval(20)
        while process.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.2) }
        if process.isRunning {
          process.terminate()
          failure = "探测超时。"
        } else {
          let data = pipe.fileHandleForReading.readDataToEndOfFile()
          if let text = String(data: data, encoding: .utf8),
             let range = text.range(of: "\"limit\"\\s*:\\s*(\\d+)", options: .regularExpression) {
            let digits = text[range].replacingOccurrences(of: "\"limit\"", with: "")
              .replacingOccurrences(of: ":", with: "").trimmingCharacters(in: .whitespaces)
            if let bytes = Double(digits) { limitGB = (bytes / 1_073_741_824.0 * 10).rounded() / 10 }
          }
          if limitGB <= 0 { failure = "探测输出无法解析。" }
        }
      } catch {
        failure = error.localizedDescription
      }
      DispatchQueue.main.async {
        if let failure {
          self.statusText = "探测失败：\(failure)；保持当前默认，不启动超大堆。"
        } else {
          self.measuredHeapMaxGB = max(heapMinGB, min(heapMaxGB, Int(floor(limitGB + 0.05))))
          self.statusText = "实测 heap_size_limit = \(String(format: "%.2f", limitGB)) GiB；可用上限 \(self.measuredHeapMaxGB) GiB。"
        }
        self.pushState()
      }
    }
  }

  private func pushState() {
    guard let webView else { return }
    let payload = statePayload()
    guard JSONSerialization.isValidJSONObject(payload),
          let data = try? JSONSerialization.data(withJSONObject: payload),
          let json = String(data: data, encoding: .utf8) else { return }
    webView.evaluateJavaScript("window.launcher && window.launcher.render(\(json));", completionHandler: nil)
  }

  private func statePayload() -> [String: Any] {
    let selected = selectedInstance
    let mode = normalizedMode(selected?.mode)
    let rows: [[String: Any]] = instances.map { item in
      let resolved = executableURL(for: item)
      return [
        "name": item.name,
        "heapGB": item.heapGB,
        "archiveGB": item.archiveGB,
        "executablePath": item.executablePath,
        "mode": normalizedMode(item.mode),
        "modeLabel": modeLabel(item.mode),
        "status": resolved == nil ? "缺少可执行文件" : "就绪",
        "ready": resolved != nil,
      ]
    }
    return [
      "version": launcherVersion,
      "selected": selected?.name ?? "",
      "instances": rows,
      "mode": mode,
      "modeLabel": modeLabel(mode),
      "modeDetail": modeDetail(mode),
      "modeText": modeText,
      "busy": busy,
      "status": statusText,
      "measuredHeapMaxGB": measuredHeapMaxGB,
      "heapMinGB": heapMinGB,
      "heapMaxGB": heapMaxGB,
      "archiveMinGB": archiveMinGB,
      "archiveMaxGB": archiveMaxGB,
      "configRoot": configRoot.path,
      "dataRoot": dataRoot.path,
    ]
  }

  // MARK: - WKScriptMessageHandler

  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.name == "launcher", let body = message.body as? [String: Any] else { return }
    let action = (body["action"] as? String ?? "").lowercased()
    switch action {
    case "ready":
      pushState()
      refreshModeStatus()
    case "select":
      if let name = body["name"] as? String { selectInstance(name) }
    case "create":
      createInstance()
    case "save":
      saveFromEditor(body)
    case "remove":
      removeSelected()
    case "launch":
      launchSelected()
    case "browse":
      browseExecutable()
    case "probe":
      probeHeap()
    case "mode":
      if let mode = body["mode"] as? String { switchMode(normalizedMode(mode)) }
    case "refresh":
      refreshModeStatus()
    default:
      break
    }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard let snapshotPath else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
      let configuration = WKSnapshotConfiguration()
      configuration.rect = webView.bounds
      webView.takeSnapshot(with: configuration) { image, _ in
        if let image, let tiff = image.tiffRepresentation,
           let bitmap = NSBitmapImageRep(data: tiff),
           let png = bitmap.representation(using: .png, properties: [:]) {
          try? png.write(to: URL(fileURLWithPath: snapshotPath))
        }
        NSApp.terminate(nil)
      }
    }
  }

  func windowWillClose(_ notification: Notification) {
    statusTimer?.invalidate()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

@main
struct LauncherApp {
  static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let controller = LauncherController()
    let delegate = AppDelegate(controller: controller)
    app.delegate = delegate
    app.run()
  }
}

private final class AppDelegate: NSObject, NSApplicationDelegate {
  let controller: LauncherController
  init(controller: LauncherController) { self.controller = controller }
  func applicationDidFinishLaunching(_ notification: Notification) {
    controller.start()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

