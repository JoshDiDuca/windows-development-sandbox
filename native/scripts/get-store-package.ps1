#Requires -Version 5.1
# Fetches a Microsoft Store app's package files (the .msix and the frameworks it needs) into -OutDir from Microsoft's
# public Store delivery service, the same one the Store app and Windows Update talk to. No Microsoft account, no
# sign-in, no winget: a free app needs none of them (winget download --source msstore needs a signed-in account and
# fails without one). Prints one line of JSON: { ok, message, files: [file names in OutDir],
# dependencies: [the names among them that are frameworks] }.
# host/apps/store-package.ts hashes and checks the files; the sandbox installs them with Add-AppxPackage, which
# verifies the publisher's signature (nothing is repacked here, and every file is checked against the digest the
# service lists for it).
# The request shapes follow ThioJoe/Windows-Sandbox-Tools (MIT), which learned them from the Store app's own traffic.
param(
    [Parameter(Mandatory = $true)][string]$ProductId,
    [Parameter(Mandatory = $true)][string]$PackageName,
    [Parameter(Mandatory = $true)][string]$OutDir
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = 'SilentlyContinue'

function Finish([bool]$ok, [string]$message, $files, $dependencies) {
    @{ ok = $ok; message = $message; files = @($files); dependencies = @($dependencies) } | ConvertTo-Json -Compress
    exit 0
}

if ($ProductId -notmatch '^[A-Z0-9]{12}$') { Finish $false 'That is not a Microsoft Store product id.' @() @() }
if ($PackageName -notmatch '^[A-Za-z0-9.]{1,100}$') { Finish $false 'That is not a package name.' @() @() }

$wsse = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd'
$wsu = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd'
$service = 'http://www.microsoft.com/SoftwareDistribution/Server/ClientWebService'
$endpoint = 'https://fe3.delivery.mp.microsoft.com/ClientWebService/client.asmx'
$endpointCr = 'https://fe3cr.delivery.mp.microsoft.com/ClientWebService/client.asmx'
$headers = @{ 'Content-Type' = 'application/soap+xml; charset=utf-8' }
$timeFormat = "yyyy-MM-dd'T'HH:mm:ss.fff'Z'"

$build = [Environment]::OSVersion.Version.Build
$branch = 'vb_release'
if ($build -ge 26100) { $branch = 'ge_release' } elseif ($build -ge 22000) { $branch = 'ni_release' }
$device = 'E:BranchReadinessLevel=CB&amp;CurrentBranch=' + $branch + '&amp;OEMModel=Virtual%20Machine&amp;FlightRing=Retail&amp;AttrDataVer=321&amp;InstallLanguage=en-US&amp;OSUILocale=en-US&amp;InstallationType=Client&amp;FlightingBranchName=&amp;OSSkuId=48&amp;App=WU_STORE&amp;ProcessorManufacturer=GenuineIntel&amp;OEMName_Uncleaned=Microsoft%20Corporation&amp;AppVer=1407.2503.28012.0&amp;OSArchitecture=AMD64&amp;IsFlightingEnabled=1&amp;TelemetryLevel=1&amp;DefaultUserRegion=39070&amp;WuClientVer=1310.2503.26012.0&amp;OSVersion=10.0.' + $build + '.0&amp;DeviceFamily=Windows.Desktop'

function Get-Header([string]$action, [string]$to, [string]$extra) {
    '<a:Action s:mustUnderstand="1">' + $service + '/' + $action + '</a:Action>' +
    '<a:MessageID>urn:uuid:' + [guid]::NewGuid() + '</a:MessageID>' +
    '<a:To s:mustUnderstand="1">' + $to + '</a:To>' +
    '<o:Security s:mustUnderstand="1" xmlns:o="' + $wsse + '">' + $extra +
    '<wuws:WindowsUpdateTicketsToken wsu:id="ClientMSA" xmlns:wsu="' + $wsu + '" xmlns:wuws="http://schemas.microsoft.com/msus/2014/10/WindowsUpdateAuthorization">' +
    '<TicketType Name="MSA" Version="1.0" Policy="MBI_SSL"><user/></TicketType></wuws:WindowsUpdateTicketsToken></o:Security>'
}

function Send-Soap([string]$uri, [string]$header, [string]$body) {
    $xml = '<s:Envelope xmlns:a="http://www.w3.org/2005/08/addressing" xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Header>' +
        $header + '</s:Header><s:Body>' + $body + '</s:Body></s:Envelope>'
    (Invoke-WebRequest -Uri $uri -Method Post -Body $xml -Headers $headers -UseBasicParsing -TimeoutSec 60).Content
}

try {
    # 1. The product's update category.
    $catalog = Invoke-RestMethod -Uri ('https://displaycatalog.mp.microsoft.com/v7.0/products/' + $ProductId + '?market=US&languages=en-US') -UseBasicParsing -TimeoutSec 60
    $categoryId = $null
    foreach ($availability in @($catalog.Product.DisplaySkuAvailabilities)) {
        $id = $availability.Sku.Properties.FulfillmentData.WuCategoryId
        if ($id) { $categoryId = [string]$id; break }
    }
    if (-not $categoryId -or $categoryId -notmatch '^[0-9a-fA-F-]{36}$') { Finish $false ('The Store lists no downloadable package for product ' + $ProductId + '.') @() @() }

    # 2. A cookie, then the file list for that category.
    $cookieXml = Send-Soap $endpoint (Get-Header 'GetCookie' $endpoint '') ('<GetCookie xmlns="' + $service + '"/>')
    $cookie = ([xml]$cookieXml).Envelope.Body.GetCookieResponse.GetCookieResult.EncryptedData
    if (-not $cookie) { Finish $false 'The Store service gave no session cookie.' @() @() }

    $now = (Get-Date).ToUniversalTime()
    $timestamp = '<Timestamp xmlns="' + $wsu + '"><Created>' + $now.ToString($timeFormat) + '</Created><Expires>' + $now.AddMinutes(5).ToString($timeFormat) + '</Expires></Timestamp>'
    $installed = (1, 2, 3, 11, 19, 2359974, 5169044, 8788830, 23110993, 23110994, 54341900, 59830006, 59830007, 59830008, 60484010, 62450018, 62450019, 62450020, 98959022, 98959023, 98959024, 98959025, 98959026, 104433538, 129905029, 130040031, 132387090, 132393049, 133399034, 138537048, 140377312, 143747671, 158941041, 158941042, 158941043, 158941044, 159123858, 159130928, 164836897, 164847386, 164848327, 164852241, 164852246, 164852253 | ForEach-Object { '<int>' + $_ + '</int>' }) -join ''
    $syncBody = '<SyncUpdates xmlns="' + $service + '"><cookie><Expiration>' + (Get-Date).AddYears(10).ToUniversalTime().ToString('u').Replace(' ', 'T') + '</Expiration><EncryptedData>' + $cookie + '</EncryptedData></cookie>' +
        '<parameters><ExpressQuery>false</ExpressQuery><InstalledNonLeafUpdateIDs>' + $installed + '</InstalledNonLeafUpdateIDs><SkipSoftwareSync>false</SkipSoftwareSync><NeedTwoGroupOutOfScopeUpdates>false</NeedTwoGroupOutOfScopeUpdates>' +
        '<FilterAppCategoryIds><CategoryIdentifier><Id>' + $categoryId + '</Id></CategoryIdentifier></FilterAppCategoryIds><TreatAppCategoryIdsAsInstalled>true</TreatAppCategoryIdsAsInstalled><AlsoPerformRegularSync>false</AlsoPerformRegularSync><ComputerSpec/>' +
        '<ExtendedUpdateInfoParameters><XmlUpdateFragmentTypes><XmlUpdateFragmentType>Extended</XmlUpdateFragmentType></XmlUpdateFragmentTypes><Locales><string>en-US</string><string>en</string></Locales></ExtendedUpdateInfoParameters>' +
        '<ClientPreferredLanguages><string>en-US</string></ClientPreferredLanguages><ProductsParameters><SyncCurrentVersionOnly>false</SyncCurrentVersionOnly><DeviceAttributes>' + $device + '</DeviceAttributes><CallerAttributes>Interactive=1;IsSeeker=1;</CallerAttributes><Products/></ProductsParameters></parameters></SyncUpdates>'
    $syncXml = Send-Soap $endpointCr (Get-Header 'SyncUpdates' $endpointCr $timestamp) $syncBody

    # The update records come back as HTML-encoded XML fragments.
    Add-Type -AssemblyName System.Web
    $sync = ([xml][System.Web.HttpUtility]::HtmlDecode($syncXml)).Envelope.Body.SyncUpdatesResponse.SyncUpdatesResult
    $extended = @($sync.ExtendedUpdateInfo.Updates.Update)
    $pattern = '^(?<Name>.+?)_(?<Version>\d+\.\d+\.\d+\.\d+)_(?<Arch>[a-zA-Z0-9]+)_(?<Resource>.*?)_(?<Publisher>[a-hjkmnp-tv-z0-9]{13})$'
    $candidates = @()
    foreach ($update in @($sync.NewUpdates.UpdateInfo | Where-Object { $_.Xml.Properties.SecuredFragment })) {
        $info = $extended | Where-Object { $_.ID -eq $update.ID } | Select-Object -First 1
        if (-not $info) { continue }
        $file = @($info.Xml.Files.File) | Where-Object { $_.FileName -and $_.FileName -notlike 'Abm_*' } | Select-Object -First 1
        if (-not $file) { continue }
        $full = [string]$file.GetAttribute('InstallerSpecificIdentifier')
        $extension = [IO.Path]::GetExtension([string]$file.FileName).ToLowerInvariant()
        if ($extension -notmatch '^\.(msix|appx|msixbundle|appxbundle)$') { continue }
        if ($full -notmatch $pattern) { continue }
        $identity = $Matches
        # 64-bit Windows: the 32-bit and ARM builds of a framework are left out.
        if ($identity.Arch -notin @('x64', 'neutral')) { continue }
        $candidates += [pscustomobject]@{
            Name = $identity.Name; Version = [version]$identity.Version; Full = $full; Extension = $extension
            FileName = [string]$file.FileName; Digest = [string]$file.Digest; DigestAlgorithm = [string]$file.DigestAlgorithm
            UpdateId = [string]$update.Xml.UpdateIdentity.UpdateID; Revision = [string]$update.Xml.UpdateIdentity.RevisionNumber
        }
    }
    # The newest version of each package only.
    $chosen = @($candidates | Group-Object Name | ForEach-Object { $_.Group | Sort-Object Version -Descending | Select-Object -First 1 })
    $main = $chosen | Where-Object { $_.Name -ieq $PackageName } | Select-Object -First 1
    if (-not $main) { Finish $false ('The Store has no 64-bit package named ' + $PackageName + ' for product ' + $ProductId + '.') @() @() }

    # 3. A download address for each file, then the files.
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    $names = @()
    $dependencies = @()
    foreach ($package in $chosen) {
        $at = (Get-Date).ToUniversalTime()
        $secured = $endpointCr + '/secured'
        $urlHeader = Get-Header 'GetExtendedUpdateInfo2' $secured ('<u:Timestamp u:Id="_0" xmlns:u="' + $wsu + '"><u:Created>' + $at.ToString($timeFormat) + '</u:Created><u:Expires>' + $at.AddMinutes(5).ToString($timeFormat) + '</u:Expires></u:Timestamp>')
        $urlBody = '<GetExtendedUpdateInfo2 xmlns="' + $service + '"><updateIDs><UpdateIdentity><UpdateID>' + $package.UpdateId + '</UpdateID><RevisionNumber>' + $package.Revision + '</RevisionNumber></UpdateIdentity></updateIDs><infoTypes><XmlUpdateFragmentType>FileUrl</XmlUpdateFragmentType></infoTypes><deviceAttributes>' + $device + '</deviceAttributes></GetExtendedUpdateInfo2>'
        $locations = ([xml](Send-Soap $secured $urlHeader $urlBody)).Envelope.Body.GetExtendedUpdateInfo2Response.GetExtendedUpdateInfo2Result.FileLocations.FileLocation
        $baseName = [IO.Path]::GetFileNameWithoutExtension($package.FileName)
        $url = ($locations | Where-Object { $_.Url -like ('*' + $baseName + '*') } | Select-Object -First 1).Url
        # The delivery network serves plain http: the digest below and the package signature are what make it safe.
        if (-not $url -or $url -notmatch '^https?://[A-Za-z0-9.-]+\.microsoft\.com/') { throw ('The Store gave no download address for ' + $package.Full + '.') }
        $name = $package.Full + $package.Extension
        $target = Join-Path $OutDir $name
        Invoke-WebRequest -Uri $url -OutFile $target -UseBasicParsing -TimeoutSec 1200
        # The service lists a digest for each file: a file that does not match it is never kept.
        $algorithm = if ($package.DigestAlgorithm -match '256') { 'SHA256' } elseif ($package.DigestAlgorithm -match 'SHA1') { 'SHA1' } else { $null }
        if (-not $algorithm -or -not $package.Digest) { throw ('The Store lists no digest for ' + $name + ', so it is not kept.') }
        $hash = (Get-FileHash -LiteralPath $target -Algorithm $algorithm).Hash
        $expected = ([BitConverter]::ToString([Convert]::FromBase64String($package.Digest)) -replace '-', '')
        if ($hash -ne $expected) {
            Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
            throw ($name + ' does not match the digest the Store lists for it.')
        }
        $names += $name
        if ($package -ne $main) { $dependencies += $name }
    }
}
catch {
    Finish $false ('The Store download failed: ' + ($_.Exception.Message -replace '[^\x20-\x7E]', '')) @() @()
}
Finish $true 'ok' $names $dependencies
