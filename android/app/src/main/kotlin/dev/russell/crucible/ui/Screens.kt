package dev.russell.crucible.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import dev.russell.crucible.ServerApi.Check
import dev.russell.crucible.ServerInput
import dev.russell.crucible.parseServer
import kotlinx.coroutines.launch

@Composable
private fun Page(content: @Composable () -> Unit) {
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 32.dp).widthIn(max = 560.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) { content() }
    }
}

@Composable
private fun Muted(text: String) = Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)

/**
 * First launch, and later "App settings". A release build has its server fixed (`fixedServer`):
 * the screen says where Crucible is and how signing in works, and asks only whether to notify. A
 * debug build asks for a test server's address and access token, checked against GET /api/health
 * before they are kept.
 */
@Composable
fun SetupScreen(
    first: Boolean,
    server: String,
    fixedServer: Boolean,
    token: String,
    notify: Boolean,
    allowHttp: Boolean,
    version: String,
    check: suspend (origin: String, token: String) -> Check,
    onSave: (origin: String, token: String, notify: Boolean) -> Unit,
    onCancel: () -> Unit,
) {
    var serverText by remember { mutableStateOf(server) }
    var tokenText by remember { mutableStateOf(token) }
    var notifyOn by remember { mutableStateOf(notify) }
    var busy by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var unreachable by remember { mutableStateOf(false) } // offer "Save anyway"
    val scope = rememberCoroutineScope()

    fun connect() {
        problem = null
        unreachable = false
        val origin = when (val p = parseServer(serverText, allowHttp)) {
            is ServerInput.Bad -> {
                problem = p.why
                return
            }
            is ServerInput.Ok -> p.origin
        }
        busy = true
        scope.launch {
            val result = check(origin, tokenText.trim())
            busy = false
            when (result) {
                is Check.Ok -> onSave(origin, tokenText.trim(), notifyOn)
                is Check.BadToken -> problem = if (tokenText.isBlank()) "This server needs its access token." else "The server is there, but that is not its access token."
                is Check.NotCrucible -> problem = "That does not look like a Crucible server. ${result.detail}"
                is Check.Unreachable -> {
                    unreachable = true
                    problem = "Cannot reach the server. Is it running, and can this phone reach it? (${result.detail})"
                }
            }
        }
    }

    if (fixedServer) {
        Page {
            Text(if (first) "Crucible" else "App settings", style = MaterialTheme.typography.headlineSmall)
            Muted(
                "Crucible is at $server. The first time, and then once a month, it asks you to sign in: " +
                    "enter your email address and the code that is sent to it.",
            )
            NotifySwitch(notifyOn) { notifyOn = it }
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Button({ onSave(server, "", notifyOn) }) { Text(if (first) "Continue" else "Save") }
                if (!first) QuietButton(onCancel, text = "Cancel")
            }
            Spacer(Modifier.height(8.dp))
            Muted("Version $version.")
        }
        return
    }

    Page {
        Text(if (first) "Connect to Crucible" else "Server settings", style = MaterialTheme.typography.headlineSmall)
        Muted(
            "A test build: enter the address of a Crucible server (http:// is allowed) and its access token, " +
                "if its config.toml sets one.",
        )
        OutlinedTextField(
            serverText, { serverText = it },
            label = { Text("Server address") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            modifier = Modifier.fillMaxWidth().testTag("server"),
        )
        OutlinedTextField(
            tokenText, { tokenText = it },
            label = { Text("Access token") },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            modifier = Modifier.fillMaxWidth().testTag("token"),
        )
        NotifySwitch(notifyOn) { notifyOn = it }
        problem?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("problem")) }
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Button(::connect, enabled = !busy) { Text(if (busy) "Checking…" else "Connect") }
            if (unreachable) {
                OutlinedButton({
                    (parseServer(serverText, allowHttp) as? ServerInput.Ok)?.let { onSave(it.origin, tokenText.trim(), notifyOn) }
                }, enabled = !busy, colors = outlined()) { Text("Save anyway") }
            }
            if (!first) QuietButton(onCancel, enabled = !busy, text = "Cancel")
        }
        Spacer(Modifier.height(8.dp))
        Muted("The token is kept on this phone only, encrypted. Version $version.")
    }
}

@Composable
private fun NotifySwitch(on: Boolean, onChange: (Boolean) -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text("Notifications")
            Muted("Quick questions at your chosen times, and tonight's five half an hour before bed.")
        }
        Switch(on, onChange, modifier = Modifier.testTag("notify"))
    }
}

/** The page itself could not be loaded, and the app has no offline copy of it yet. */
@Composable
fun UnreachableScreen(server: String, detail: String, fixedServer: Boolean, onRetry: () -> Unit, onSettings: () -> Unit) {
    Page {
        Text("Cannot reach Crucible", style = MaterialTheme.typography.headlineSmall)
        Text("The app needs to reach $server. Is this phone online? If it is, the server may be down for a moment.")
        Muted(
            "Once Crucible has been opened online in this app, it starts without the server too, with the sessions you " +
                "downloaded for offline use. This phone has no such copy yet, or it was cleared.",
        )
        Muted("($detail)")
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Button(onRetry) { Text("Try again") }
            OutlinedButton(onSettings, colors = outlined()) { Text(if (fixedServer) "App settings" else "Server settings") }
        }
    }
}

sealed class UploadState {
    data class Confirm(val name: String, val size: Long) : UploadState()
    data class Sending(val name: String, val sent: Long, val size: Long) : UploadState()
    data class Done(val message: String) : UploadState()
    data class Failed(val message: String) : UploadState()
}

private fun size(bytes: Long) = if (bytes < 1_048_576) "${(bytes + 1023) / 1024} kB" else "%.1f MB".format(bytes / 1_048_576.0)

@Composable
private fun outlined() = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.onSurface)

/** A quiet text button in the text colour: the accent is too light for text on the light background. */
@Composable
private fun QuietButton(onClick: () -> Unit, enabled: Boolean = true, text: String) =
    TextButton(onClick, enabled = enabled, colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.onSurface)) { Text(text) }

/** A book shared to the app: confirm, send, report. */
@Composable
fun UploadDialog(state: UploadState, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = { if (state !is UploadState.Sending) onDismiss() },
        title = { Text(if (state is UploadState.Failed) "Not added" else "Add a textbook") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                when (state) {
                    is UploadState.Confirm -> Text(
                        "Add “${state.name}”" + (if (state.size >= 0) " (${size(state.size)})" else "") +
                            " to your library? It is sent to your Crucible server.",
                    )
                    is UploadState.Sending -> {
                        Text("Sending “${state.name}”…")
                        if (state.size > 0) LinearProgressIndicator({ (state.sent.toFloat() / state.size).coerceIn(0f, 1f) }, Modifier.fillMaxWidth())
                        else LinearProgressIndicator(Modifier.fillMaxWidth())
                    }
                    is UploadState.Done -> Text(state.message)
                    is UploadState.Failed -> Text(state.message)
                }
            }
        },
        confirmButton = {
            when (state) {
                is UploadState.Confirm -> Button(onConfirm, Modifier.testTag("upload-confirm")) { Text("Add") }
                is UploadState.Sending -> {}
                else -> Button(onDismiss) { Text("OK") }
            }
        },
        dismissButton = {
            if (state is UploadState.Confirm) QuietButton(onDismiss, text = "Cancel")
        },
    )
}
