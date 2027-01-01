package echo;

import grpcdc.Server;
import grpcdc.Transport;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.PrintStream;
import java.util.Base64;
import org.teavm.jso.JSBody;

/** TeaVM worker. All application calls use the generated Echo classes. */
public final class EchoWorker implements Transport.Worker {
    @JSBody(script = "return self.rpc.isServer();")
    private static native boolean isServer();
    @JSBody(script = "self.rpc.ready();")
    private static native void ready();
    @JSBody(params = "data", script = "self.rpc.send(data);")
    private static native void sendFrame(String data);
    @JSBody(params = "millis", script = "return self.rpc.receive(millis);")
    private static native String receive(int millis);
    @JSBody(params = "data", script = "self.rpc.done(data);")
    private static native void done(String data);
    @JSBody(params = "msg", script = "self.postMessage({type:'error',message:msg});")
    private static native void fail(String msg);

    public void send(byte[] frame) {
        sendFrame(Base64.getEncoder().encodeToString(frame));
    }

    public byte[] recv(int millis) throws EOFException {
        String data = receive(millis);
        if (data.equals("closed")) throw new EOFException();
        return data.equals("timeout") ? null : Base64.getDecoder().decode(data);
    }

    public static void main(String[] args) {
        try {
            grpcdc.BrowserControl.install();
            var transport = new EchoWorker();
            if (isServer()) {
                var server = new Server();
                EchoGrpcDc.registerEchoServer(server, new EchoServiceImpl());
                var endpoint = server.serveTransport(transport);
                ready();
                endpoint.runWorker();
            } else {
                var bytes = new ByteArrayOutputStream();
                EchoClientStdio.exercise(transport, new PrintStream(bytes));
                done(bytes.toString());
            }
        } catch (Throwable e) {
            fail(e.toString());
        }
    }
}
