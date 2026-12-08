// Weng v1.3.2 macOS process inspection, suspension and reversible nice helper.
// Build:
//   swiftc -O -target arm64-apple-macos13.0 -o weng-mode-helper weng-mode-helper.swift
// Commands: status, list, inspect, suspend, resume, priority, responsive.
// Suspension uses SIGSTOP/SIGCONT and is restricted to same-user Fang workers;
// the UI never selects Finder, WindowServer, the main DSH window or the launcher.
import Foundation
import AppKit
import Darwin

private let hardDenied: Set<String> = [
  "launchd", "kernel_task", "windowserver", "finder", "dock", "systemuiserver",
  "controlcenter", "notificationcenter", "loginwindow", "sshd", "securityd",
  "opendirectoryd", "configd", "coreaudiod", "mds", "mdworker", "mds_stores",
  "weng-mode-helper", "性能模式—启动器", "脚手架+", "deepseek harness",
]

private let priorityAllowed: Set<String> = [
  "node", "dsh", "dsh-arm64", "dsh-x64", "fang-job-host",
  "deepseek harness", "脚手架+",
]

private let sstop: Int32 = 4

private func lower(_ value: String) -> String { value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }

private func writeJSON(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: []) else {
    FileHandle.standardOutput.write(Data("{\"ok\":false,\"error\":\"json-encode-failed\"}\n".utf8))
    return
  }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
}

private func failure(_ code: String, _ detail: String) -> Never {
  writeJSON(["ok": false, "error": code, "detail": detail])
  exit(2)
}

private func commString(_ tuple: inout (CChar, CChar, CChar, CChar, CChar, CChar, CChar, CChar, CChar, CChar, CChar, CChar, CChar, CChar, CChar, CChar)) -> String {
  withUnsafePointer(to: &tuple) { pointer in
    pointer.withMemoryRebound(to: CChar.self, capacity: 16) { String(cString: $0) }
  }
}

private struct Identity {
  let pid: Int32
  let ppid: Int32
  let image: String
  let path: String
  let startMicros: Int64
  let status: Int32
}

private func processIdentity(_ pid: Int32) -> Identity? {
  guard pid > 1 else { return nil }
  var bsd = proc_bsdinfo()
  let bsdSize = Int32(MemoryLayout<proc_bsdinfo>.size)
  let bsdRead = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, bsdSize)
  guard bsdRead == bsdSize else { return nil }
  var pathBuffer = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
  let pathLength = proc_pidpath(pid, &pathBuffer, UInt32(pathBuffer.count))
  let path = pathLength > 0 ? String(cString: pathBuffer) : ""
  let image = path.isEmpty ? commString(&bsd.pbi_comm) : (path as NSString).lastPathComponent
  let start = Int64(bsd.pbi_start_tvsec) * 1_000_000 + Int64(bsd.pbi_start_tvusec)
  return Identity(pid: pid, ppid: Int32(bsd.pbi_ppid), image: image, path: path, startMicros: start, status: Int32(bsd.pbi_status))
}

private func workingSetMB(_ pid: Int32) -> Double {
  var info = proc_taskinfo()
  let size = Int32(MemoryLayout<proc_taskinfo>.size)
  let read = proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &info, size)
  guard read == size else { return 0 }
  return (Double(info.pti_resident_size) / 1_048_576.0 * 10).rounded() / 10
}

private func commandLine(_ pid: Int32) -> String {
  var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
  var size = 0
  guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > 4 else { return "" }
  var buffer = [UInt8](repeating: 0, count: size)
  guard sysctl(&mib, 3, &buffer, &size, nil, 0) == 0 else { return "" }
  let argc = buffer.withUnsafeBytes { $0.load(as: Int32.self) }
  var index = 4
  while index < size && buffer[index] != 0 { index += 1 }
  index += 1
  while index < size && buffer[index] == 0 { index += 1 }
  var args: [String] = []
  let count = max(0, Int(argc) - 1)
  for _ in 0..<count {
    let start = index
    while index < size && buffer[index] != 0 { index += 1 }
    if start < index, let text = String(bytes: buffer[start..<index], encoding: .utf8) { args.append(text) }
    index += 1
  }
  return args.joined(separator: " ")
}

private func listRows() -> [[String: Any]] {
  let count = proc_listallpids(nil, 0)
  guard count > 0 else { return [] }
  var pids = [pid_t](repeating: 0, count: Int(count) + 64)
  let actual = pids.withUnsafeMutableBytes { raw -> Int32 in
    proc_listallpids(raw.baseAddress, Int32(raw.count))
  }
  guard actual > 0 else { return [] }
  var rows: [[String: Any]] = []
  for index in 0..<Int(actual) {
    let pid = pids[index]
    guard pid > 1, let identity = processIdentity(pid) else { continue }
    let image = identity.image
    let app = NSRunningApplication(processIdentifier: pid)
    let mainWindow = app?.activationPolicy == .regular && app?.isFinishedLaunching == true
    var row: [String: Any] = [
      "pid": Int(pid),
      "ppid": Int(identity.ppid),
      "name": image,
      "executablePath": identity.path,
      "commandLine": commandLine(pid),
      "createdAt": String(identity.startMicros),
      "workingSetMB": workingSetMB(pid),
      "mainWindow": mainWindow,
      "priority": Int(getpriority(PRIO_PROCESS, id_t(pid))),
      "protectedImage": hardDenied.contains(lower(image)),
    ]
    row["status"] = Int(identity.status)
    rows.append(row)
  }
  return rows
}

private func requireIdentity(_ args: [String], usage: String) -> Identity {
  guard args.count >= 4, let pid = Int32(args[1]), pid > 1, let expected = Int64(args[2]), expected > 0, !args[3].isEmpty else {
    failure("identity-required", usage)
  }
  guard let identity = processIdentity(pid) else { failure("process-not-found", "The process has exited.") }
  guard identity.startMicros == expected, lower(identity.image) == lower(args[3]) else {
    failure("process-identity-mismatch", "PID identity changed; no process action was performed.")
  }
  return identity
}

private func changeSuspension(_ args: [String], suspend: Bool) -> Never {
  let identity = requireIdentity(Array(args.dropFirst()), usage: "<suspend|resume> <pid> <expectedStartMicros> <expectedImage> [trim]")
  if identity.pid == getpid() || hardDenied.contains(lower(identity.image)) {
    failure("protected-process", "The selected process is hard-protected.")
  }
  let signal = suspend ? SIGSTOP : SIGCONT
  if kill(identity.pid, signal) != 0 {
    let code = errno
    if code == ESRCH { failure("process-not-found", "The process has exited.") }
    if code == EPERM { failure("open-process-failed", "Operation not permitted for this process.") }
    failure("signal-failed", String(cString: strerror(code)))
  }
  writeJSON([
    "ok": true, "pid": Int(identity.pid), "image": identity.image,
    "startTicks": String(identity.startMicros), "suspended": suspend,
    "workingSetTrimmed": false,
  ])
  exit(0)
}

private func changePriority(_ args: [String]) -> Never {
  guard args.count >= 5, let pid = Int32(args[1]), pid > 1, let expected = Int64(args[2]), expected > 0, !args[3].isEmpty else {
    failure("priority-identity-required", "Usage: priority <pid> <expectedStartMicros> <expectedImage> <above-normal|normal|below-normal|nice>")
  }
  guard priorityAllowed.contains(lower(args[3])) else {
    failure("priority-protected-process", "Only explicitly identified DSH processes can change priority.")
  }
  guard let identity = processIdentity(pid), identity.startMicros == expected, lower(identity.image) == lower(args[3]) else {
    failure("process-identity-mismatch", "PID identity changed; no priority action was performed.")
  }
  let policy = lower(args[4])
  let desired: Int32
  switch policy {
  case "above-normal": desired = -5
  case "normal": desired = 0
  case "below-normal": desired = 5
  default:
    guard let nice = Int32(policy) else { failure("priority-not-allowed", "Unknown priority policy.") }
    desired = nice
  }
  errno = 0
  let original = getpriority(PRIO_PROCESS, id_t(pid))
  if original == -1 && errno != 0 { failure("priority-query-failed", String(cString: strerror(errno))) }
  if desired == original {
    writeJSON(["ok": true, "pid": Int(pid), "image": identity.image, "startTicks": String(identity.startMicros),
               "originalPriority": Int(original), "priority": Int(original), "elevated": true])
    exit(0)
  }
  // Lowering scheduling priority (positive nice) cannot be undone without root.
  // Never create a state the caller cannot restore; report a no-op instead.
  if desired > original && geteuid() != 0 {
    writeJSON(["ok": true, "pid": Int(pid), "image": identity.image, "startTicks": String(identity.startMicros),
               "originalPriority": Int(original), "priority": Int(original), "requestedPriority": Int(desired),
               "elevated": false, "note": "positive-nice-not-reversible-without-root"])
    exit(0)
  }
  if setpriority(PRIO_PROCESS, id_t(pid), desired) != 0 {
    let code = errno
    // Raising above normal needs root. Above-normal is best-effort on macOS.
    if (code == EPERM || code == EACCES) && desired < original {
      writeJSON(["ok": true, "pid": Int(pid), "image": identity.image, "startTicks": String(identity.startMicros),
                 "originalPriority": Int(original), "priority": Int(original), "requestedPriority": Int(desired),
                 "elevated": false, "note": "permission-denied-best-effort"])
      exit(0)
    }
    if code == ESRCH { failure("process-not-found", "The process has exited.") }
    failure("priority-set-failed", String(cString: strerror(code)))
  }
  writeJSON(["ok": true, "pid": Int(pid), "image": identity.image, "startTicks": String(identity.startMicros),
             "originalPriority": Int(original), "priority": Int(desired), "elevated": true])
  exit(0)
}

private func inspect(_ pid: Int32) -> Never {
  guard pid > 1, let identity = processIdentity(pid) else { failure("process-not-found", "The process has exited.") }
  writeJSON([
    "ok": true, "pid": Int(pid), "image": identity.image, "startTicks": String(identity.startMicros),
    "workingSetMB": workingSetMB(pid), "priority": Int(getpriority(PRIO_PROCESS, id_t(pid))),
    "status": Int(identity.status), "hasExited": false,
  ])
  exit(0)
}

private func responsive(_ pid: Int32) -> Never {
  guard pid > 1, let identity = processIdentity(pid) else { failure("process-not-found", "The process has exited.") }
  let app = NSRunningApplication(processIdentifier: pid)
  let hasWindow = app?.activationPolicy == .regular && app?.isFinishedLaunching == true
  writeJSON(["ok": true, "pid": Int(pid), "hasWindow": hasWindow, "responding": identity.status != sstop])
  exit(0)
}

private let args = CommandLine.arguments
let command = args.count > 1 ? lower(args[1]) : "status"
switch command {
case "status":
  writeJSON([
    "ok": true, "supported": true, "isAdministrator": geteuid() == 0,
    "pid": Int(getpid()), "architecture": "arm64", "platform": "darwin",
  ])
case "list":
  writeJSON(["ok": true, "rows": listRows()])
case "inspect":
  guard args.count >= 3, let pid = Int32(args[2]) else { failure("bad-pid", "A positive PID is required.") }
  inspect(pid)
case "suspend":
  changeSuspension(args, suspend: true)
case "resume":
  changeSuspension(args, suspend: false)
case "priority":
  changePriority(Array(args.dropFirst()))
case "responsive":
  guard args.count >= 3, let pid = Int32(args[2]) else { failure("bad-pid", "A positive PID is required.") }
  responsive(pid)
default:
  failure("unknown-command", "Supported commands: status, list, inspect, suspend, resume, priority, responsive.")
}
