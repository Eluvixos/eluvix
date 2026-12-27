// watchOS (SwiftUI) WatchTalk Client binding for Eluvix :3591
import Foundation

public struct WatchTalkComplications: Codable {
    public let clusterShield: String
    public let nextCommitment: String
    public let pendingApprovals: Int
}

public struct WatchTalkClient {
    public let hostPort: String
    public let watchToken: String

    public func endpointURL() -> URL? {
        return URL(string: "wss://\(hostPort)/v1/voice?token=\(watchToken)")
    }
}
