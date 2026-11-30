package space.vacp.mobile;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(VacpMobileProbePlugin.class);
        registerPlugin(VacpWorkbenchPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
