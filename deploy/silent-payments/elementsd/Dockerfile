# elementsd from the official release, checked against the SHA256SUMS.asc of that release.
FROM debian:12-slim AS fetch
ARG ELEMENTS_VERSION=23.3.4
ARG TARGETARCH=amd64
ARG SHA256_amd64=a758151ace3f21008ab162067ffce9e0e526a1b5d55995e2c30d9cd7ccda41a0
ARG SHA256_arm64=ee20cc20302bf7a41a063241f59f17a0a2e4d18479c2fff9cbdbfc6c25919510
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl
RUN set -eu; \
	case "$TARGETARCH" in \
		amd64) arch=x86_64; sha="$SHA256_amd64" ;; \
		arm64) arch=aarch64; sha="$SHA256_arm64" ;; \
		*) echo "Unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
	esac; \
	file="elements-${ELEMENTS_VERSION}-${arch}-linux-gnu.tar.gz"; \
	curl -fsSL --retry 5 -o "/tmp/$file" \
		"https://github.com/ElementsProject/elements/releases/download/elements-${ELEMENTS_VERSION}/$file"; \
	echo "$sha  /tmp/$file" | sha256sum -c -; \
	mkdir /out; \
	tar -xzf "/tmp/$file" -C /out --strip-components=2 \
		"elements-${ELEMENTS_VERSION}/bin/elementsd" "elements-${ELEMENTS_VERSION}/bin/elements-cli"

FROM debian:12-slim
RUN useradd --uid 1000 --create-home elements && install -d -o elements -g elements /data
COPY --from=fetch /out/elementsd /out/elements-cli /usr/local/bin/
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 755 /usr/local/bin/entrypoint.sh
USER elements
VOLUME /data
EXPOSE 7041
ENTRYPOINT ["entrypoint.sh"]
