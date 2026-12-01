package space.vacp.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "VacpMobileProbe")
public class VacpMobileProbePlugin extends Plugin {
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final AtomicBoolean probing = new AtomicBoolean();

    @PluginMethod
    public void probe(PluginCall call) {
        if (!probing.compareAndSet(false, true)) {
            call.reject("A VACP probe is already running", "PROBE_BUSY");
            return;
        }
        worker.execute(() -> {
            try {
                int status = VacpTlsProbe.probe(call.getString("origin"), call.getString("fingerprint"));
                JSObject result = new JSObject();
                result.put("status", status);
                result.put("protocol", "TLSv1.3");
                call.resolve(result);
            } catch (VacpTlsProbe.ProbeException error) {
                call.reject("VACP connection check failed", error.code);
            } finally {
                probing.set(false);
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        worker.shutdownNow();
    }
}
