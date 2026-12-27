// watchOS (SwiftUI) WatchTalk Full-Duplex Client binding for Eluvix :3591
import Foundation
import Combine

public struct WatchTalkComplications: Codable, Equatable {
    public let clusterShield: String
    public let nextCommitment: String
    public let pendingApprovals: Int
    public let updatedAt: String?
}

private let voiceAllowedKinds: Set<String> = [
    "file-issue",
    "run-report",
    "delegate-work",
    "reminder-complete",
]

@MainActor
public final class WatchTalkClient: ObservableObject {
    public let hostPort: String
    public let watchToken: String

    @Published public private(set) var isConnected: Bool = false
    @Published public private(set) var complications: WatchTalkComplications?
    @Published public private(set) var lastTranscript: String = ""
    @Published public private(set) var lastReply: String = ""
    @Published public private(set) var lastError: String?

    public var onAudioFrame: ((Data) -> Void)?

    private var session: URLSession
    private var task: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?

    public init(hostPort: String, watchToken: String, session: URLSession = .shared) {
        self.hostPort = hostPort
        self.watchToken = watchToken
        self.session = session
    }

    public func endpointURL() -> URL? {
        let encoded = watchToken.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? watchToken
        return URL(string: "wss://\(hostPort)/v1/voice?token=\(encoded)")
    }

    public func connect() {
        guard task == nil, let url = endpointURL() else { return }
        let ws = session.webSocketTask(with: url)
        self.task = ws
        ws.resume()
        self.isConnected = true
        receiveTask = Task { [weak self] in
            await self?.receiveLoop()
        }
    }

    public func disconnect() {
        receiveTask?.cancel()
        receiveTask = nil
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
        isConnected = false
    }

    public func sendAudioFrame(_ data: Data) async throws {
        guard let task else { return }
        try await task.send(.data(data))
    }

    public func sendBargeIn() async throws {
        guard let task else { return }
        try await task.send(.string(#"{"type":"barge_in"}"#))
    }

    public func approveVoiceAction(approvalId: String, actionKind: String) async -> Bool {
        guard voiceAllowedKinds.contains(actionKind.lowercased()), let task else {
            lastError = "Action '\(actionKind)' requires a Passkey tap on iPhone."
            return false
        }
        let payload: [String: String] = [
            "type": "voice_approve",
            "approvalId": approvalId,
            "actionKind": actionKind,
        ]
        guard let raw = try? JSONSerialization.data(withJSONObject: payload),
              let text = String(data: raw, encoding: .utf8) else { return false }
        do {
            try await task.send(.string(text))
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    private func receiveLoop() async {
        while !Task.isCancelled, let task {
            do {
                let message = try await task.receive()
                switch message {
                case .data(let audioData):
                    onAudioFrame?(audioData)
                case .string(let text):
                    handleControlMessage(text)
                @unknown default:
                    break
                }
            } catch {
                lastError = error.localizedDescription
                isConnected = false
                self.task = nil
                break
            }
        }
    }

    private func handleControlMessage(_ text: String) {
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else { return }
        switch type {
        case "transcript":
            lastTranscript = obj["text"] as? String ?? ""
        case "reply_text":
            lastReply = obj["text"] as? String ?? ""
        case "complications":
            if let comp = try? JSONDecoder().decode(WatchTalkComplications.self, from: data) {
                complications = comp
            }
        case "error":
            lastError = obj["message"] as? String ?? "voice_error"
        default:
            break
        }
    }
}
