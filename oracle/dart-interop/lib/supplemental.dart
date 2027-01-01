// Independent interop fixture. grpc-dart negotiates and frames gzip.
// The test client verifies the actual message flags and gzip payloads.
// Per-query ORCA uses the upstream xDS message, distinct from TestOrcaReport.
import 'dart:convert';

import 'package:grpc/grpc.dart' as grpc;

import 'gen/grpc/testing/messages.pb.dart';
import 'gen/xds/data/orca/v3/orca_load_report.pb.dart';
import 'test_service.dart';

class SupplementalTestService extends TestService {
  @override
  Future<SimpleResponse> unaryCall(
      grpc.ServiceCall call, SimpleRequest request) async {
    final response = await super.unaryCall(call, request);
    if (request.hasOrcaPerQueryReport()) {
      final input = request.orcaPerQueryReport;
      final report = OrcaLoadReport(
        cpuUtilization: input.cpuUtilization,
        memUtilization: input.memoryUtilization,
        requestCost: input.requestCost,
        utilization: input.utilization,
      );
      call.trailers!['endpoint-load-metrics-bin'] =
          base64Encode(report.writeToBuffer());
    }
    return response;
  }
}
