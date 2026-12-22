// Takes the contents out of a minidump and leaves what a stack trace needs: in the memory it holds (thread stacks and
// bits around them) only values that are addresses in a module or a stack stay. MiniDumpFilterMemory is documented to
// do this, and leaves text on a stack where it was (seen with dbghelp 10.0.22621). C# 5.
using System;
using System.Collections.Generic;
using System.IO;

namespace AgentSandbox
{
    public static class DumpFilter
    {
        private const uint Signature = 0x504D444D;
        private const uint ThreadListStream = 3;
        private const uint ModuleListStream = 4;
        private const uint MemoryListStream = 5;
        private const uint Memory64ListStream = 9;

        // CONTEXT (x64), learn.microsoft.com/windows/win32/api/winnt/ns-winnt-context
        private const int ContextBytes = 1232;
        private const int ContextFlagsOffset = 0x30;
        private const uint ContextXState = 0x40;
        private const int RipOffset = 0xF8;
        private const int XmmOffset = 0x1A0;
        private const int XmmBytes = 0x100;
        private const int VectorOffset = 0x300;
        private const int VectorBytes = 0x1A0;

        private struct Range
        {
            public ulong Start;
            public ulong Size;
            public uint Rva;

            public bool Holds(ulong address)
            {
                return address >= Start && address - Start < Size;
            }
        }

        /// <summary>Changes the dump in place; throws InvalidDataException when it is not one this can vouch for.</summary>
        public static void Apply(byte[] data, int length)
        {
            if (length < 32 || U32(data, length, 0) != Signature)
            {
                throw new InvalidDataException("not a minidump");
            }
            uint threads = 0, modules = 0, memory = 0;
            uint directory = U32(data, length, 12);
            uint streams = U32(data, length, 8);
            for (uint i = 0; i < streams; i++)
            {
                long entry = directory + 12L * i;
                uint rva = U32(data, length, entry + 8);
                switch (U32(data, length, entry))
                {
                    case ThreadListStream:
                        threads = rva;
                        break;
                    case ModuleListStream:
                        modules = rva;
                        break;
                    case MemoryListStream:
                        memory = rva;
                        break;
                    case Memory64ListStream:
                        throw new InvalidDataException("the dump holds the program's memory");
                }
            }
            if (threads == 0 || modules == 0 || memory == 0)
            {
                throw new InvalidDataException("the dump has no threads, modules or stacks");
            }

            List<Range> images = new List<Range>();
            for (uint i = 0; i < U32(data, length, modules); i++)
            {
                long entry = modules + 4 + 108L * i;
                images.Add(new Range { Start = U64(data, length, entry), Size = U32(data, length, entry + 8) });
            }
            List<Range> stacks = new List<Range>();
            List<ulong> running = new List<ulong>();
            for (uint i = 0; i < U32(data, length, threads); i++)
            {
                long entry = threads + 4 + 48L * i;
                stacks.Add(new Range { Start = U64(data, length, entry + 24), Size = U32(data, length, entry + 32), Rva = U32(data, length, entry + 36) });
                running.Add(Registers(data, length, entry + 40));
            }
            List<Range> kept = new List<Range>(images);
            kept.AddRange(stacks);
            // A stack is normally in the memory list too, at the same place in the file: twice changes nothing.
            List<Range> held = new List<Range>(stacks);
            for (uint i = 0; i < U32(data, length, memory); i++)
            {
                long entry = memory + 4 + 16L * i;
                held.Add(new Range { Start = U64(data, length, entry), Size = U32(data, length, entry + 8), Rva = U32(data, length, entry + 12) });
            }
            foreach (Range range in held)
            {
                // The instructions a thread stands at: code of a module, needed to walk its stack.
                bool code = running.Exists(range.Holds) && images.Exists(m => m.Holds(range.Start));
                if (!code)
                {
                    Blank(data, length, range, kept);
                }
            }
        }

        /// <summary>Blanks the registers that carry data (vector registers); returns where the thread stands.</summary>
        private static ulong Registers(byte[] data, int length, long location)
        {
            uint size = U32(data, length, location);
            uint rva = U32(data, length, location + 4);
            if (size < ContextBytes)
            {
                throw new InvalidDataException("a thread's registers are not those of a 64-bit program");
            }
            Check(length, rva, size);
            Array.Clear(data, (int)rva + XmmOffset, XmmBytes);
            Array.Clear(data, (int)rva + VectorOffset, VectorBytes);
            if (size > ContextBytes)
            {
                Array.Clear(data, (int)rva + ContextBytes, (int)size - ContextBytes);
                BitConverter.GetBytes((uint)ContextBytes).CopyTo(data, location);
                uint flags = U32(data, length, rva + ContextFlagsOffset) & ~ContextXState;
                BitConverter.GetBytes(flags).CopyTo(data, rva + ContextFlagsOffset);
            }
            return U64(data, length, rva + RipOffset);
        }

        private static void Blank(byte[] data, int length, Range range, List<Range> kept)
        {
            Check(length, range.Rva, (long)range.Size);
            int at = (int)range.Rva;
            int end = at + (int)range.Size;
            // Addresses lie on multiples of 8 in the program's memory, not in the file.
            int first = Math.Min(end, at + (int)((8 - range.Start % 8) % 8));
            Array.Clear(data, at, first - at);
            for (at = first; at + 8 <= end; at += 8)
            {
                ulong value = BitConverter.ToUInt64(data, at);
                if (value != 0 && !kept.Exists(k => k.Holds(value)))
                {
                    Array.Clear(data, at, 8);
                }
            }
            Array.Clear(data, at, end - at);
        }

        private static void Check(int length, long offset, long size)
        {
            if (offset < 0 || size < 0 || offset + size > length)
            {
                throw new InvalidDataException("a part of the dump is outside the file");
            }
        }

        private static uint U32(byte[] data, int length, long offset)
        {
            Check(length, offset, 4);
            return BitConverter.ToUInt32(data, (int)offset);
        }

        private static ulong U64(byte[] data, int length, long offset)
        {
            Check(length, offset, 8);
            return BitConverter.ToUInt64(data, (int)offset);
        }
    }
}
