import { useState, useEffect } from 'react';
import { api } from '../api/client.js';
import { useVault } from '../store/vault.jsx';
import { authenticatePasskey } from '../crypto/prf.js';
import { derivePassphraseKey } from '../crypto/passphrase.js';
import { unwrapMEK, unwrapWithAny, generateMEK, wrapMEK } from '../crypto/mek.js';
import { encryptVaultItem } from '../crypto/vault.js';
import { serializeCredential } from '../crypto/util.js';
import { getSecureMEK, isBiometricAvailable } from '../crypto/native-auth.js';
import { importMEK } from '../crypto/mek.js';

export function Unlock() {
  const [keys, setKeys] = useState([]);
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState('passphrase'); // passphrase, passkey, or recovery
  const { unlockVault, wrappedKeys } = useVault();

  useEffect(() => {
    if (wrappedKeys) {
      setKeys(wrappedKeys);
    } else {
      api.getKeys().then(setKeys).catch(err => setError(err.message));
    }
  }, [wrappedKeys]);

  // Attempt native biometric unlock on mount
  useEffect(() => {
    let mounted = true;
    const attemptNativeUnlock = async () => {
      try {
        if (!(await isBiometricAvailable())) return;
        const exportedMek = await getSecureMEK();
        if (exportedMek && mounted) {
          setLoading(true);
          const mek = await importMEK(exportedMek);
          await api.verifyAuth('passphrase'); // Log access
          await unlockVault(mek);
        }
      } catch (err) {
        if (err.message?.includes('KEY_INVALIDATED')) {
          // Biometric enrollments changed since the MEK was sealed.
          // User must unlock once via passphrase to re-register biometrics.
          if (mounted) setError('Your biometrics changed. Unlock with your passphrase to re-register.');
        }
        // BIOMETRIC_ERROR (user canceled) and other transient errors fall through silently.
      } finally {
        if (mounted) setLoading(false);
      }
    };
    attemptNativeUnlock();
    return () => { mounted = false; };
  }, [unlockVault]);


  const handlePassphraseUnlock = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const ppKeys = keys.filter(k => k.type === 'passphrase');
      if (ppKeys.length === 0) throw new Error('No passphrase configured.');

      const mek = await unwrapWithAny(ppKeys, async (k) => (await derivePassphraseKey(passphrase, k.salt)).unwrappingKey);
      if (!mek) throw new Error('Incorrect vault passphrase');

      await api.verifyAuth('passphrase');
      await unlockVault(mek);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const [recoveryInput, setRecoveryInput] = useState('');
  const handleRecoveryUnlock = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const recKeys = keys.filter(k => k.type === 'recovery');
      if (recKeys.length === 0) throw new Error('No recovery key registered.');

      // 1. Parse hex to bytes
      const rawKey = new Uint8Array(recoveryInput.match(/.{1,2}/g).map(byte => parseInt(byte, 16)));
      if (rawKey.length !== 32) throw new Error('Invalid recovery key length.');

      // 2. Import as AES-KW
      const unwrappingKey = await crypto.subtle.importKey(
        "raw", rawKey,
        { name: "AES-KW" },
        false,
        ["wrapKey", "unwrapKey"]
      );

      // 3. Unwrap
      const mek = await unwrapWithAny(recKeys, async () => unwrappingKey);
      if (!mek) throw new Error('Incorrect recovery key.');

      await api.verifyAuth('passphrase'); // We use passphrase type for simplicity
      await unlockVault(mek);
    } catch (err) {
      setError('Recovery failed: ' + err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleInitializeVault = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      // 1. Generate new Master Encryption Key (MEK)
      const newMek = await generateMEK();

      // 2. Derive wrapping key from the passphrase
      const { unwrappingKey, salt } = await derivePassphraseKey(passphrase);

      // 3. Wrap MEK
      const wrappedMEK = await wrapMEK(newMek, unwrappingKey);

      // 4. Save to server as the first key
      await api.addKey({
        type: 'passphrase',
        label: 'Primary Passphrase',
        wrappedMEK,
        iv: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12)))),
        salt
      });

      // 5. Initialize vault index (empty)
      const encryptedIndex = await encryptVaultItem(newMek, []);
      await api.putIndex(encryptedIndex.iv, encryptedIndex.ciphertext);

      // 6. Unlock
      await unlockVault(newMek);
    } catch (err) {
      setError('Initialization failed: ' + err.message);
    } finally {
      setLoading(false);
    }
  };

  const handlePasskeyUnlock = async () => {
    setLoading(true);
    setError('');
    try {
      // Use null to allow any resident passkey (matches Login.jsx behavior)
      const { assertion, unwrappingKey } = await authenticatePasskey(
        null,
        async () => {
          const res = await api.getChallenge();
          return Uint8Array.from(atob(res.challenge), c => c.charCodeAt(0));
        }
      );

      // Identify which PRF key was used
      const credentialId = btoa(String.fromCharCode(...new Uint8Array(assertion.rawId)));
      const prfKey = keys.find(k => k.type === 'prf' && k.credentialId === credentialId);
      
      if (!prfKey) {
        throw new Error('This passkey is not enrolled for vault unlocking. Please use the device you registered with.');
      }

      const serializedAssertion = serializeCredential(assertion);
      const mek = await unwrapMEK(prfKey.wrappedMEK, unwrappingKey);
      await api.verifyAuth('prf', serializedAssertion);
      await unlockVault(mek);
    } catch (err) {
      console.error("Passkey Unlock Error:", err);
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  if (keys.length === 0 && !loading && !error) {
    return (
      <div style={{ 
        minHeight: '100vh', display: 'flex', justifyContent: 'center', alignItems: 'center', 
        backgroundColor: 'var(--bg-deep)', padding: '2rem' 
      }}>
        <div className="animate-fade card" style={{ width: '100%', maxWidth: '420px', textAlign: 'center' }}>
          <div style={{ 
            fontSize: '4rem', marginBottom: '2rem', 
            display: 'inline-block', padding: '1.5rem', 
            borderRadius: '50%', backgroundColor: 'rgba(0, 212, 255, 0.05)',
            boxShadow: '0 0 50px var(--accent-glow)',
            border: '1px solid var(--accent)'
          }}>
            🆕
          </div>
          <h1 style={{ marginBottom: '0.75rem', fontSize: '2rem' }}>Initialize Your Vault</h1>
          <p style={{ color: 'var(--text-dim)', marginBottom: '2.5rem', fontSize: '1.05rem' }}>
            Set a master passphrase to secure your vault. <br/>
            <strong style={{ color: 'var(--accent)' }}>This cannot be recovered if lost!</strong>
          </p>
          
          <form onSubmit={handleInitializeVault}>
            <input 
              type="password" 
              placeholder="Create Master Passphrase" 
              value={passphrase} 
              onChange={e => setPassphrase(e.target.value)}
              required
              style={{ width: '100%', padding: '1.25rem', marginBottom: '1.5rem', fontSize: '1.1rem', textAlign: 'center' }}
            />
            <button 
              type="submit" 
              disabled={loading}
              style={{ 
                width: '100%', padding: '1.25rem', borderRadius: '12px', 
                backgroundColor: 'var(--accent)', color: '#000', border: 'none', 
                fontWeight: '800', fontSize: '1.1rem', opacity: loading ? 0.7 : 1
              }}
            >
              {loading ? 'Initializing...' : 'Create Secure Vault'}
            </button>
          </form>
          {error && <p style={{ color: 'var(--error)', marginTop: '1.5rem', fontSize: '0.95rem', backgroundColor: 'rgba(255,77,77,0.1)', padding: '0.75rem', borderRadius: '8px' }}>{error}</p>}
        </div>
      </div>
    );
  }

  return (
    <div style={{ 
      minHeight: '100vh', display: 'flex', justifyContent: 'center', alignItems: 'center', 
      backgroundColor: 'var(--bg-deep)', padding: '2rem' 
    }}>
      <div className="animate-fade card" style={{ width: '100%', maxWidth: '420px', textAlign: 'center' }}>
        <div style={{ 
          fontSize: '4rem', marginBottom: '2rem', 
          display: 'inline-block', padding: '1.5rem', 
          borderRadius: '50%', backgroundColor: 'var(--bg-deep)',
          boxShadow: '0 0 50px var(--accent-glow)',
          border: '1px solid var(--accent)'
        }}>
          🛡️
        </div>
        
        <h1 style={{ marginBottom: '0.75rem', fontSize: '2.25rem' }}>Unlock Vault</h1>
        <p style={{ color: 'var(--text-dim)', marginBottom: '2.5rem', fontSize: '1.1rem' }}>Enter your master credentials to decrypt.</p>

        <div style={{ display: 'flex', gap: '0.4rem', marginBottom: '2.5rem', padding: '0.5rem', backgroundColor: '#000', borderRadius: '16px', border: '1px solid var(--border)' }}>
          <button 
            onClick={() => setMode('passphrase')} 
            style={{ 
              flex: 1, padding: '0.85rem', borderRadius: '12px', border: 'none', 
              backgroundColor: mode === 'passphrase' ? 'var(--bg-card)' : 'transparent',
              color: mode === 'passphrase' ? 'var(--accent)' : 'var(--text-dim)',
              fontSize: '0.9rem', fontWeight: '700'
            }}
          >
            Passphrase
          </button>
          <button 
            onClick={() => setMode('passkey')} 
            style={{ 
              flex: 1, padding: '0.85rem', borderRadius: '12px', border: 'none', 
              backgroundColor: mode === 'passkey' ? 'var(--bg-card)' : 'transparent',
              color: mode === 'passkey' ? 'var(--accent)' : 'var(--text-dim)',
              fontSize: '0.9rem', fontWeight: '700'
            }}
          >
            Passkey
          </button>
          <button 
            onClick={() => setMode('recovery')} 
            style={{ 
              flex: 1, padding: '0.85rem', borderRadius: '12px', border: 'none', 
              backgroundColor: mode === 'recovery' ? 'var(--bg-card)' : 'transparent',
              color: mode === 'recovery' ? '#fbbf24' : 'var(--text-dim)',
              fontSize: '0.9rem', fontWeight: '700'
            }}
          >
            Recovery
          </button>
        </div>

        {mode === 'passphrase' ? (
          <form onSubmit={handlePassphraseUnlock}>
            <input 
              type="password" 
              placeholder="Master Passphrase" 
              value={passphrase} 
              onChange={e => setPassphrase(e.target.value)}
              required
              style={{ width: '100%', padding: '1.25rem', marginBottom: '1.5rem', fontSize: '1.1rem', textAlign: 'center' }}
            />
            <button 
              type="submit" 
              disabled={loading}
              style={{ 
                width: '100%', padding: '1.25rem', borderRadius: '14px', 
                backgroundColor: 'var(--accent)', color: 'var(--text-on-accent)', border: 'none', 
                fontWeight: '900', fontSize: '1.1rem', opacity: loading ? 0.7 : 1,
                boxShadow: '0 10px 30px var(--accent-glow)'
              }}
            >
              {loading ? 'Decrypting...' : 'Open Secure Vault'}
            </button>
          </form>
        ) : mode === 'passkey' ? (
          <button 
            onClick={handlePasskeyUnlock}
            disabled={loading}
            style={{ 
              width: '100%', padding: '1.25rem', borderRadius: '12px', 
              backgroundColor: 'var(--bg-deep)', color: 'var(--accent)', 
              border: '1px solid var(--accent)', fontWeight: '800', 
              fontSize: '1.1rem', opacity: loading ? 0.7 : 1,
              boxShadow: '0 0 20px var(--accent-glow)'
            }}
          >
            {loading ? 'Verifying...' : 'Use Biometrics / Passkey'}
          </button>
        ) : (
          <form onSubmit={handleRecoveryUnlock}>
            <input 
              type="text" 
              placeholder="Enter 64-character hex key" 
              value={recoveryInput} 
              onChange={e => setRecoveryInput(e.target.value)}
              required
              style={{ width: '100%', padding: '1.25rem', marginBottom: '1.5rem', fontSize: '0.9rem', textAlign: 'center', color: '#fbbf24', border: '1px solid #fbbf24' }}
            />
            <button 
              type="submit" 
              disabled={loading}
              style={{ 
                width: '100%', padding: '1.25rem', borderRadius: '14px', 
                backgroundColor: '#fbbf24', color: '#000', border: 'none', 
                fontWeight: '900', fontSize: '1.1rem', opacity: loading ? 0.7 : 1,
                boxShadow: '0 10px 30px rgba(251, 191, 36, 0.2)'
              }}
            >
              {loading ? 'Recovering...' : 'Restore Vault Access'}
            </button>
            <p style={{ fontSize: '0.85rem', color: 'var(--text-dim)', marginTop: '1.5rem' }}>
              <strong style={{ color: '#fbbf24' }}>Warning:</strong> Recovery will grant full access to the vault.
            </p>
          </form>
        )}

        {error && <p style={{ color: 'var(--error)', marginTop: '1.5rem', fontSize: '0.95rem', backgroundColor: 'rgba(255,77,77,0.1)', padding: '0.75rem', borderRadius: '8px' }}>{error}</p>}
      </div>
    </div>
  );
}
