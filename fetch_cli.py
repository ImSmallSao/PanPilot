"""Install the verified upstream CLI without extracting arbitrary archive paths."""
import hashlib
import io
import os
import platform
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZipFile

VERSION = 'v4.0.1'
DIGESTS = {
    'amd64': 'ffbf6d15eef8f7df06ad59d46e7347c71d725dec24d1f558357bd27d16aa65b3',
    'arm64': 'd1d5e0ba44cdfad219ea12749dce1103a07873d9adf89dcf64dafc47aea44e53',
}


def install():
    arch = {'x86_64': 'amd64', 'aarch64': 'arm64'}.get(platform.machine())
    if platform.system() != 'Linux' or arch not in DIGESTS:
        raise SystemExit('仅支持 Linux AMD64 或 ARM64')
    name = f'BaiduPCS-Go-{VERSION}-linux-{arch}'
    url = f'https://github.com/qjfoidnh/BaiduPCS-Go/releases/download/{VERSION}/{name}.zip'
    with urlopen(url, timeout=120) as response:
        archive = response.read()
    if hashlib.sha256(archive).hexdigest() != DIGESTS[arch]:
        raise SystemExit('BaiduPCS-Go SHA256 校验失败')
    with ZipFile(io.BytesIO(archive)) as source:
        path = Path('BaiduPCS-Go.part')
        path.write_bytes(source.read(f'{name}/BaiduPCS-Go'))
        path.chmod(0o755)
        os.replace(path, 'BaiduPCS-Go')


if __name__ == '__main__':
    install()
