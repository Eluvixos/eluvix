// Wear OS (Kotlin / Compose) WatchTalk Full-Duplex Client binding for Eluvix :3591
package com.eluvixos.watchtalk

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.net.URLEncoder

data class WatchTalkComplications(
    val clusterShield: String,
    val nextCommitment: String,
    val pendingApprovals: Int,
    val updatedAt: String? = null
)

class WatchTalkClient(
    private val hostPort: String,
    private val watchToken: String,
    private val client: OkHttpClient = OkHttpClient(),
    private val onAudioFrame: ((ByteArray) -> Unit)? = null
) : WebSocketListener() {

    private val voiceAllowedKinds = setOf(
        "file-issue",
        "run-report",
        "delegate-work",
        "reminder-complete"
    )

    private var socket: WebSocket? = null
    private val _complications = MutableStateFlow<WatchTalkComplications?>(null)
    val complications: StateFlow<WatchTalkComplications?> = _complications.asStateFlow()

    private val _lastTranscript = MutableStateFlow("")
    val lastTranscript: StateFlow<String> = _lastTranscript.asStateFlow()

    private val _lastReply = MutableStateFlow("")
    val lastReply: StateFlow<String> = _lastReply.asStateFlow()

    private val _connected = MutableStateFlow(false)
    val connected: StateFlow<Boolean> = _connected.asStateFlow()

    fun buildEndpointUrl(): String {
        val encoded = URLEncoder.encode(watchToken, "UTF-8")
        return "wss://$hostPort/v1/voice?token=$encoded"
    }

    fun connect() {
        if (socket != null) return
        val req = Request.Builder().url(buildEndpointUrl()).build()
        socket = client.newWebSocket(req, this)
    }

    fun disconnect() {
        socket?.close(1000, "client_disconnect")
        socket = null
        _connected.value = false
    }

    fun sendAudioFrame(opusBytes: ByteArray): Boolean =
        socket?.send(opusBytes.toByteString()) ?: false

    fun sendBargeIn(): Boolean =
        socket?.send("""{"type":"barge_in"}""") ?: false

    fun approveVoiceAction(approvalId: String, actionKind: String): Boolean {
        if (!voiceAllowedKinds.contains(actionKind.lowercase())) return false
        val msg = JSONObject()
            .put("type", "voice_approve")
            .put("approvalId", approvalId)
            .put("actionKind", actionKind)
            .toString()
        return socket?.send(msg) ?: false
    }

    override fun onOpen(webSocket: WebSocket, response: Response) {
        _connected.value = true
    }

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        onAudioFrame?.invoke(bytes.toByteArray())
    }

    override fun onMessage(webSocket: WebSocket, text: String) {
        val json = runCatching { JSONObject(text) }.getOrNull() ?: return
        when (json.optString("type")) {
            "transcript" -> _lastTranscript.value = json.optString("text", "")
            "reply_text" -> _lastReply.value = json.optString("text", "")
            "complications" -> {
                _complications.value = WatchTalkComplications(
                    clusterShield = json.optString("clusterShield", "green"),
                    nextCommitment = json.optString("nextCommitment", ""),
                    pendingApprovals = json.optInt("pendingApprovals", 0),
                    updatedAt = json.optString("updatedAt").takeIf { it.isNotBlank() }
                )
            }
        }
    }

    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        _connected.value = false
        socket = null
    }

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        _connected.value = false
        socket = null
    }
}
