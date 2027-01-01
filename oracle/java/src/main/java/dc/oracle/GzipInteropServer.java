package dc.oracle;

import io.grpc.Server;
import io.grpc.netty.shaded.io.grpc.netty.NettyServerBuilder;
import io.grpc.stub.ServerCallStreamObserver;
import io.grpc.stub.StreamObserver;
import io.grpc.testing.integration.Messages.StreamingOutputCallRequest;
import io.grpc.testing.integration.Messages.StreamingOutputCallResponse;
import io.grpc.testing.integration.TestServiceImpl;
import java.net.InetSocketAddress;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;

/**
 * Supplemental peer for grpc-java's streaming response compression case.
 * Keep the upstream handler and select gzip before it sends the first reply.
 * The stock TestServiceServer is exercised independently.
 */
public final class GzipInteropServer {
  public static void main(String[] args) throws Exception {
    ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor();
    TestServiceImpl service = new TestServiceImpl(worker) {
      @Override
      public void streamingOutputCall(
          StreamingOutputCallRequest request, StreamObserver<StreamingOutputCallResponse> out) {
        ((ServerCallStreamObserver<?>) out).setCompression("gzip");
        super.streamingOutputCall(request, out);
      }
    };
    Server server = NettyServerBuilder
        .forAddress(new InetSocketAddress("127.0.0.1", Integer.parseInt(args[0])))
        .addService(service)
        .build();
    try {
      server.start().awaitTermination();
    } finally {
      server.shutdownNow();
      worker.shutdownNow();
    }
  }
}
