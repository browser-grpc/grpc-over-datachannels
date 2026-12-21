import Foundation
import SwiftUI
import VisionKit
import AVFoundation

private let paths = String(cString: dc_methods()).components(separatedBy: "\n")
private let hasEcho = ["Unary", "ServerStream", "ClientStream", "Bidi"].allSatisfy {
    paths.contains("/echo.Echo/" + $0)
}

private struct ScanInvite: UIViewControllerRepresentable {
    var found: (String) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(found) }
    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
                                                recognizesMultipleItems: false)
        scanner.delegate = context.coordinator
        return scanner
    }
    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {
        if !scanner.isScanning {
            do { try scanner.startScanning() } catch { found("") }
        }
    }
    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.stopScanning()
    }
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let found: (String) -> Void
        init(_ found: @escaping (String) -> Void) { self.found = found }
        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem],
                         allItems: [RecognizedItem]) {
            for item in items {
                if case .barcode(let barcode) = item, let code = barcode.payloadStringValue,
                   code.hasPrefix("grpc-dc://dial/") {
                    scanner.stopScanning()
                    found(code)
                    break
                }
            }
        }
    }
}

private let files = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]

// No web view or signaling endpoint. The C callback runs on the worker thread.
private func transfer(_ code: String, _ servers: String, _ token: String, _ path: String = "", _ body: String = "", _ turn: String = "") {
    DispatchQueue.global(qos: .userInitiated).async {
        dc_rpc(code, servers, token, path, body, turn) { kind, bytes in
            guard let bytes else { return }
            let message = String(cString: bytes)
            DispatchQueue.main.async {
                Session.shared.receive(kind, message)
            }
        }
    }
}

@MainActor
final class Session: ObservableObject {
    static let shared = Session()
    @Published var code = ""
    @Published var token = ""
    @Published var status = "Only open invitations from someone you trust."
    @Published var reply = ""
    @Published var twoWay = false
    @Published var busy = false
    @Published var path = hasEcho ? "" : paths[0]
    @Published var body = ""
    @Published var relay = false
    @Published var address = ""
    @Published var username = ""
    @Published var password = ""

    func receive(_ kind: Int32, _ message: String) {
        if kind == 0 { reply = message }
        else {
            busy = false
            reply = ""
            status = message
        }
        #if INVITE_CI
        let file = files.appendingPathComponent(kind == 0 ? "reply" : "result")
        try? (kind == 0 ? message : (kind == 1 ? "ok" : "failed " + message))
            .write(to: file, atomically: true, encoding: .utf8)
        #endif
    }

    #if INVITE_CI
    func poll() {
        let request = files.appendingPathComponent("request")
        guard !busy, let text = try? String(contentsOf: request, encoding: .utf8) else { return }
        try? FileManager.default.removeItem(at: request)
        let fields = text.split(separator: " ", maxSplits: 1)
        guard fields.count == 2, let invite = URL(string: String(fields[0])), open(invite) else {
            receive(-1, "Invalid fixture")
            return
        }
        busy = true
        transfer(code, fields[1] == "-" ? "" : String(fields[1]), "")
    }
    #endif

    @discardableResult
    func open(_ url: URL) -> Bool {
        guard !busy, url.scheme == "grpc-dc", url.host == "dial", url.query == nil,
              url.fragment == nil, url.absoluteString.utf8.count <= 190 else { return false }
        token = ""
        reply = ""
        twoWay = false
        relay = false
        password = ""
        code = url.absoluteString.replacingOccurrences(of: "%5B", with: "[")
            .replacingOccurrences(of: "%5D", with: "]")
        status = "Review the server and certificate before connecting."
        return true
    }

    func start() {
        guard !busy else { return }
        busy = true
        status = "Connecting…"
        transfer(code.trimmingCharacters(in: .whitespacesAndNewlines),
                 twoWay ? "auto:stun.l.google.com:19302,stun.cloudflare.com:3478" : "", token,
                 path, body, relay ? [address, username, password].joined(separator: "\n") : "")
        password = ""
        token = ""
    }
}

@main
struct InviteApp: App {
    @State private var scan = false
    @StateObject private var session = Session.shared
    var body: some Scene {
        WindowGroup {
            #if INVITE_CI
            Text("Local Direct Echo test").task {
                while !Task.isCancelled {
                    session.poll()
                    try? await Task.sleep(nanoseconds: 50_000_000)
                }
            }
            #else
            NavigationStack {
                Form {
                    Section("Direct invitation") {
                        TextField("Paste grpc-dc://dial/…", text: $session.code, axis: .vertical)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .font(.system(.footnote, design: .monospaced))
                            .onChange(of: session.code) { _, _ in session.token = "" }
                        if DataScannerViewController.isSupported {
                            Button("Scan invitation QR") {
                                Task {
                                    let allowed = await AVCaptureDevice.requestAccess(for: .video)
                                    if allowed && DataScannerViewController.isAvailable { scan = true }
                                    else { session.status = "Camera unavailable. Paste the invitation instead." }
                                }
                            }
                        }
                        Picker("Method", selection: $session.path) {
                            if hasEcho { Text("Echo check (four calls)").tag("") }
                            ForEach(paths, id: \.self) { Text($0).tag($0) }
                        }
                        if !session.path.isEmpty {
                            TextField("Protobuf base64, one per line, or . for empty", text: $session.body, axis: .vertical)
                                .autocorrectionDisabled().textInputAutocapitalization(.never)
                        }
                        SecureField("Optional access token", text: $session.token)
                        Toggle("Allow return code after direct attempts", isOn: $session.twoWay)
                        if session.twoWay {
                            Text("Contacts Google and Cloudflare STUN. Share the reply within 120 seconds or before expiry.").font(.footnote)
                        }
                        Toggle("Allow TURN as a last resort", isOn: $session.relay)
                        if session.relay {
                            TextField("Trusted TURN UDP host:port", text: $session.address)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                            TextField("TURN username", text: $session.username).textInputAutocapitalization(.never)
                            SecureField("TURN password", text: $session.password)
                        }
                        Button("Connect and run") { session.start() }
                            .disabled(session.code.isEmpty)
                    }.disabled(session.busy)
                    Section("Connection") {
                        if session.busy { ProgressView() }
                        Text(session.status).textSelection(.enabled)
                        if !session.reply.isEmpty {
                            ShareLink(item: session.reply) { Label("Share return code", systemImage: "square.and.arrow.up") }
                        }
                    }
                }.navigationTitle("Direct RPC")
            }.sheet(isPresented: $scan) {
                ScanInvite { code in
                    scan = false
                    if let url = URL(string: code), session.open(url) { return }
                    session.status = "Unable to read invitation. Paste it instead."
                }
            }.onOpenURL { url in session.open(url) }
            #endif
        }
    }
}
