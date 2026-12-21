# Serve the browser playground

From the repository root, run the following commands with Docker Compose v2.

~~~sh
docker compose -f examples/deploy/compose.yaml up --build -d
curl --fail http://127.0.0.1:8080/lab.html
~~~

Open http://localhost:8080/ and run the first RPC. Follow the two-tab link and send a chat message. Stop with `docker compose -f examples/deploy/compose.yaml down`.

## Kubernetes

Build the image above. Import `grpc-dc-playground:v0.58.1` into a local cluster or push the image to a registry you control and replace the image in kubernetes.yaml with its full immutable reference. Check the selected context and namespace first.

~~~sh
kubectl apply -f examples/deploy/kubernetes.yaml
kubectl rollout status deployment/grpc-dc-playground
kubectl port-forward service/grpc-dc-playground 8080:80
~~~

Repeat the browser checks. Use a dedicated origin behind a TLS ingress for non-local access. Keep credentials and authenticated admin apps off that origin because the playground lets users run JavaScript. The lab exchanges session descriptions within one browser profile. These manifests serve static assets only. For cross-device peers, provision [signaling](../signaling/), [authentication](../rendezvous-auth/) and a reachable [UDP relay](../relay/) separately. Keep monitoring on loopback. Delete the example with `kubectl delete -f examples/deploy/kubernetes.yaml`.
