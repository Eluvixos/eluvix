// Wear OS (Kotlin / Compose) WatchTalk Client binding for Eluvix :3591
package com.eluvixos.watchtalk

data class WatchTalkComplications(
    val clusterShield: String,
    val nextCommitment: String,
    val pendingApprovals: Int
)

class WatchTalkClient(private val hostPort: String, private val watchToken: String) {
    fun buildEndpointUrl(): String = "wss://$hostPort/v1/voice?token=$watchToken"
}
